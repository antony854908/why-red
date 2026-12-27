import fs from 'node:fs';
import path from 'node:path';
import { installedNodePackages, nearest } from './differences.mjs';
import { failingTests, failureExcerpt } from './log.mjs';
import { prependPath, runShell } from './proc.mjs';
import {
  fetchNode, makeVenv, pythonPackages, resolveNode, useVenv, venvPython,
} from './runtimes.mjs';
import { MISSING } from './sandbox.mjs';

const WIN = process.platform === 'win32';
const NATIVE_MISMATCH = /NODE_MODULE_VERSION|compiled against a different Node\.js version/;

/** Combine the changes of several atoms into one description of a run. */
export function mergeChanges(atoms) {
  const plan = { set: {}, unset: [], checkout: [], casing: [], install: false, runtime: null, order: null, args: '', nodeOptions: '' };
  for (const { change } of atoms) {
    Object.assign(plan.set, change.set);
    plan.unset.push(...(change.unset ?? []));
    if (change.checkout) plan.checkout.push(change.checkout);
    if (change.casing) plan.casing.push(change.casing);
    plan.install ||= Boolean(change.install);
    plan.runtime ??= change.runtime ?? null;
    plan.order ??= change.order ?? null;
    plan.args += change.args ?? '';
    plan.nodeOptions += change.nodeOptions ?? '';
  }
  return plan;
}

/** Runs the test command in fresh copies with chosen differences applied. */
export class Experiment {
  constructor({ repo, ci, sandbox, env, ecosystem, python, timeoutMs, signal }) {
    Object.assign(this, { repo, ci, sandbox, env, ecosystem, python, timeoutMs, signal });
    this.templates = new Map();
    this.runs = 0;
  }

  /** Resolves to { failed, phase, failures, excerpt, timedOut, ms, order }, or { skipped: reason }. */
  async run(atoms) {
    const plan = mergeChanges(atoms);
    this.runs++;
    try {
      const outcome = await this.#execute(plan);
      if (outcome.failed && plan.runtime?.ecosystem === 'node' && !plan.install && NATIVE_MISMATCH.test(outcome.output)) {
        // Native packages are built for one Node.js version, so this failure says nothing yet.
        return await this.#execute({ ...plan, install: true });
      }
      return outcome;
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      return { skipped: String(error.message ?? error), failed: false };
    }
  }

  async #execute(plan) {
    this.#check();
    const env = { ...this.env, ...plan.set };
    for (const key of plan.unset) delete env[key];
    if (plan.nodeOptions) env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ''} ${plan.nodeOptions}`.trim();
    if (plan.runtime?.ecosystem === 'node') {
      const version = await resolveNode(plan.runtime.spec);
      if (!version) throw new Error(`could not tell which Node.js release "${plan.runtime.spec}" means`);
      prependPath(env, await fetchNode(version));
      this.#check();
    }

    let template = null;
    if (plan.install || plan.runtime?.ecosystem === 'python') {
      template = await this.#installed(plan, env);
      this.#check();
      if (template.failed) {
        return this.#outcome({ code: 1, output: template.output, ms: template.ms }, 'install', [template.dir]);
      }
    }
    if (template?.venv) useVenv(env, template.venv);
    else if (this.python?.venv) {
      useVenv(env, this.python.venv);
      Object.assign(env, { UV_PROJECT_ENVIRONMENT: this.python.venv, UV_NO_SYNC: '1' });
    }

    const dir = await this.sandbox.copy(plan);
    try {
      this.sandbox.linkModules(template && this.ecosystem === 'node' ? template.dir : this.repo.root, dir);
      const cwd = path.join(dir, this.ci.directory);
      const record = path.join(this.sandbox.base, `order-${this.runs}.json`);
      if (plan.order || this.recordOrder) {
        Object.assign(env, {
          WHY_RED_ORDER: plan.order ?? '',
          WHY_RED_ORDER_OUT: record,
          PYTEST_ADDOPTS: `${env.PYTEST_ADDOPTS ?? ''} -p why_red_order`.trim(),
          PYTHONPATH: [path.join(import.meta.dirname, 'pytest'), env.PYTHONPATH].filter(Boolean).join(path.delimiter),
          PYTHONDONTWRITEBYTECODE: '1',
        });
      }
      if (plan.checkout.length) {
        // CI builds after a clean checkout, so ignored build output is not really missing there.
        for (const command of this.ci.build) {
          const built = await this.#shell(command, cwd, env);
          this.#check();
          if (built.code !== 0) return this.#outcome(built, 'build', [dir]);
        }
      }
      const result = await this.#shell(this.ci.command + plan.args, cwd, env);
      this.#check();
      const outcome = this.#outcome(result, 'test', [dir]);
      if (fs.existsSync(record)) outcome.order = JSON.parse(fs.readFileSync(record, 'utf8'));
      return outcome;
    } finally {
      this.sandbox.remove(dir);
    }
  }

  /** Stop the run when the client cancels the request. */
  #check() {
    if (this.signal?.aborted) throw this.signal.reason;
  }

  #shell(command, cwd, env) {
    // cmd.exe does not treat single quotes as quotes, the shell in CI does.
    const line = WIN && !command.includes('"') ? command.replaceAll("'", '"') : command;
    return runShell(line, { cwd, env, timeoutMs: this.timeoutMs, signal: this.signal });
  }

  #outcome(result, phase, folders) {
    let { output } = result;
    for (const folder of folders) {
      output = output.replaceAll(folder + path.sep, '').replaceAll(folder.split(path.sep).join('/') + '/', '');
    }
    output = output.replaceAll(MISSING, '');
    const failed = result.code !== 0;
    return {
      failed,
      phase,
      timedOut: Boolean(result.timedOut),
      ms: result.ms,
      output,
      failures: failed ? failingTests(output) : [],
      excerpt: failed ? failureExcerpt(output) : [],
    };
  }

  /** A copy with packages installed the way CI installs them, reused between runs. */
  async #installed(plan, env) {
    const key = JSON.stringify([plan.runtime, plan.checkout, this.ecosystem]);
    if (!this.templates.has(key)) this.templates.set(key, await this.#install(plan, env));
    return this.templates.get(key);
  }

  async #install(plan, baseEnv) {
    const env = { ...baseEnv };
    const python = this.ecosystem === 'python';
    const mine = this.ci.install.filter((line) => /\b(pip3?|uv)\b/.test(line) === python);
    if (python && !mine.length) throw new Error('the workflow has no pip or uv install step to repeat');
    const commands = mine.length ? mine : ['npm ci'];
    const dir = await this.sandbox.copy({ checkout: plan.checkout });
    let venv = null;
    if (python) {
      venv = path.join(this.sandbox.base, `venv-${this.templates.size}`);
      makeVenv(venv, this.python, plan.runtime?.spec ?? null, env);
      useVenv(env, venv);
      env.UV_PROJECT_ENVIRONMENT = venv;
    }
    const cwd = path.join(dir, this.ci.directory);
    for (const command of commands) {
      const result = await runShell(command, { cwd, env, timeoutMs: Math.max(this.timeoutMs, 600_000), signal: this.signal });
      this.#check();
      if (result.code !== 0) return { dir, venv, failed: true, output: result.output, ms: result.ms };
    }
    return { dir, venv, failed: false };
  }

  /** Versions that differ between the packages here and the ones a clean install produced. */
  installedDiff() {
    const template = [...this.templates.values()].find((entry) => !entry.failed);
    if (!template) return [];
    let mine;
    let theirs;
    if (template.venv) {
      mine = pythonPackages(this.python.file, this.env);
      theirs = pythonPackages(venvPython(template.venv), this.env);
    } else {
      mine = installedNodePackages(nearest(this.repo.root, this.ci.directory, 'node_modules') ?? this.repo.root);
      theirs = installedNodePackages(nearest(template.dir, this.ci.directory, 'node_modules') ?? template.dir);
    }
    return Object.keys(theirs)
      .filter((name) => !['pip', 'setuptools', 'wheel'].includes(name) && mine[name] !== theirs[name])
      .map((name) => ({ name: name.replace('node_modules/', ''), local: mine[name] ?? 'not installed', ci: theirs[name] }));
  }
}
