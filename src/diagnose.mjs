import fs from 'node:fs';
import path from 'node:path';
import { ddmin } from './ddmin.mjs';
import * as differences from './differences.mjs';
import { Experiment } from './experiment.mjs';
import { parseCiLog } from './log.mjs';
import { cleanEnv, killRunning } from './proc.mjs';
import { openRepo, UsageError } from './repo.mjs';
import { findPython, localNode } from './runtimes.mjs';
import { Sandbox } from './sandbox.mjs';
import { describeStep, findTestSteps, splitAssignments } from './workflow.mjs';

export const KINDS = ['timezone', 'env', 'case', 'checkout', 'install', 'runtime', 'order'];

/** The shell could not find the program, in the words of cmd.exe, sh and python -m. */
const NOT_FOUND = /is not recognized as an internal or external command|: (command )?not found\s*$|No module named (pytest|tox|uv)\s*$/m;

const readScripts = (root, directory) => {
  const dir = differences.nearest(root, directory, 'package.json');
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts ?? {};
  } catch {
    return {};
  }
};

function chooseStep(steps, { workflow, job, run }) {
  let list = steps;
  const narrow = (test) => {
    const kept = list.filter(test);
    if (kept.length) list = kept;
    return kept.length > 0;
  };
  if (workflow && !narrow((entry) => entry.file === path.basename(workflow))) {
    throw new UsageError(`No test step found in workflow ${workflow}.`);
  }
  if (job && !narrow((entry) => entry.jobId === job)) throw new UsageError(`No test step found in job ${job}.`);
  if (run) {
    const base = run.jobName.replace(/\s*\([^)]*\)\s*$/, '');
    narrow((entry) => entry.file === run.workflow);
    narrow((entry) => entry.jobId === base || String(entry.job.name ?? '').startsWith(base));
    narrow((entry) => entry.step.name === run.stepName || run.stepName === `Run ${String(entry.step.run).split('\n')[0]}`);
  }
  return list[0];
}

/** Read the repository, the workflow and the CI log, and list everything that differs. No test runs yet. */
export function survey(options = {}) {
  const cwd = path.resolve(options.cwd ?? '.');
  const repo = openRepo(cwd);
  const env = cleanEnv(options.env);
  const notes = [...(options.run?.notes ?? [])];

  const { steps, errors } = findTestSteps(repo.root);
  errors.forEach((error) => notes.push(`Could not read workflow ${error}`));
  const step = steps.length ? chooseStep(steps, options) : null;
  const here = path.relative(repo.root, fs.realpathSync.native(cwd)).split(path.sep).join('/') || '.';
  const ci = step
    ? describeStep(step, { jobName: options.run?.jobName })
    : { file: null, job: null, step: null, command: null, commandResolved: true, directory: here, runsOn: 'ubuntu-latest', env: {}, unresolved: [], runtimes: { node: [], python: [] }, install: [], build: [], notes: [] };
  notes.push(...ci.notes);

  if (options.command) {
    const split = splitAssignments(options.command);
    Object.assign(ci, { command: split.command, commandResolved: true, directory: here });
    Object.assign(env, split.env);
  } else if (!step) {
    const scripts = readScripts(repo.root, here);
    if (scripts.test) ci.command = 'npm test';
    else if (repo.tracked.some((file) => /(^|\/)(test_\w+|\w+_test)\.py$/.test(file))) ci.command = 'python -m pytest';
    else throw new UsageError('No workflow step that runs tests was found. Pass the command: why-red -- <test command>');
    notes.push('No workflow step that runs tests was found, so standard GitHub Actions settings are assumed.');
  }
  if (!ci.commandResolved) {
    throw new UsageError(`The CI command uses values only CI has: ${ci.command}\nPass the command yourself: why-red -- <test command>`);
  }

  const log = options.log || options.run?.log ? parseCiLog(options.log || options.run.log) : null;
  if (log) {
    Object.assign(ci.env, log.env);
    if (log.node) ci.runtimes.node = [log.node.split('.')[0]];
    if (log.python) ci.runtimes.python = [log.python.split('.').slice(0, 2).join('.')];
    if (!log.failures.length) notes.push('No failing test names were recognised in the CI log, so causes are not matched against it.');
  }
  if (options.run && options.run.sha !== repo.head) {
    notes.push(`CI ran commit ${options.run.sha.slice(0, 7)}, you are on ${repo.head.slice(0, 7)}.`);
  }

  const ecosystem = /\b(pytest|python3?|tox|unittest)\b/.test(ci.command) ? 'python' : 'node';
  const python = ecosystem === 'python' ? findPython(repo.root, env) : null;
  if (ecosystem === 'python' && !python) throw new UsageError('Python was not found on this machine.');
  const node = ecosystem === 'node' ? localNode(env) : null;
  const sources = differences.readSources(repo);
  const scripts = readScripts(repo.root, ci.directory);
  const caseSensitive = !fs.existsSync(path.join(repo.root, '.GIT'));

  const all = [
    differences.timezone(ci, options.localZone),
    differences.environment(ci, env, sources),
    caseSensitive ? null : differences.casing(repo, ci, sources),
    differences.checkout(repo),
    differences.packages(repo, ci, ecosystem, python, env),
    differences.runtime(ci, ecosystem, ecosystem === 'node' ? node : python?.version),
    differences.order(ci, scripts, node),
  ];
  const groups = all.filter((group) =>
    group && (!options.only?.length || options.only.includes(group.kind)) && !options.skip?.includes(group.kind));
  return { repo, env, ci, log, ecosystem, python, node, groups, notes };
}

/** true/false when the CI log names its failures, null when there is nothing to compare. */
export function matchesCi(failures, log) {
  if (!log?.failures.length) return null;
  const leaf = (name) => name.split(/ > | › |::/).at(-1).trim();
  const wanted = new Set(log.failures.map(leaf));
  return failures.some((name) => wanted.has(leaf(name)));
}

export async function diagnose(options = {}, onProgress = () => {}) {
  const found = survey(options);
  const { repo, ci, log, groups, notes } = found;
  const repeat = options.repeat ?? 3;
  const maxRuns = options.maxRuns ?? 60;
  const limitMs = options.timeoutMs ?? 600_000;
  const sandbox = new Sandbox(repo);
  const stop = () => {
    killRunning();
    sandbox.dispose();
    process.exit(130);
  };
  process.once('SIGINT', stop);

  const experiment = new Experiment({ ...found, sandbox, timeoutMs: limitMs, signal: options.signal });
  experiment.recordOrder = groups.some((group) => group.runner === 'pytest');
  const causes = [];
  const tried = [];
  const result = (verdict, extra = {}) => ({
    verdict, command: ci.command, directory: ci.directory,
    workflow: ci.file, job: ci.job, runs: experiment.runs, repeat, causes, tried, notes, ...extra,
  });

  // Runs with nothing changed, or for Python versions a clean install of the local version.
  const controls = new Map();
  const control = async (atoms, total) => {
    const key = atoms.map((atom) => atom.id).join();
    if (!controls.has(key)) controls.set(key, []);
    const runs = controls.get(key);
    while (runs.length < total) runs.push(await experiment.run(atoms));
    return runs;
  };

  const seen = new Map();
  const attempt = async (atoms) => {
    const key = atoms.map((atom) => atom.id).join('\0');
    if (!seen.has(key)) seen.set(key, await experiment.run(atoms));
    return seen.get(key);
  };
  const shrink = (atoms) =>
    ddmin(atoms, async (subset) => {
      if (experiment.runs >= maxRuns) return null;
      const outcome = await attempt(subset);
      return outcome.failed;
    });

  /** Repeat with and without the change. Returns the cause, or null when it does not hold up. */
  const confirm = async (kind, atoms) => {
    onProgress(`confirming: ${atoms.map((atom) => atom.label).join(' + ')}`);
    const first = await attempt(atoms);
    const outcomes = [first];
    while (outcomes.length < repeat) outcomes.push(await experiment.run(atoms));
    const failed = outcomes.filter((outcome) => outcome.failed);
    const needsInstall = found.ecosystem === 'python' && atoms.some((atom) => atom.change.runtime) && !atoms.some((atom) => atom.change.install);
    const without = await control(needsInstall ? [{ id: 'clean-install', change: { install: true } }] : [], repeat);
    const passed = without.filter((outcome) => !outcome.failed);
    if (needsInstall && passed.length === 0) {
      notes.push('Another Python version fails too, but so does a clean install of the one you have. Fix the packages first.');
      return null;
    }
    const cause = {
      kind,
      changes: atoms.map(({ id, label, local, ci: remote, fix }) => ({ id, label, local, ci: remote, fix })),
      with: { runs: outcomes.length, failed: failed.length },
      without: { runs: without.length, passed: passed.length },
      proven: failed.length === outcomes.length && passed.length === without.length,
      matchesCi: matchesCi(first.failures, log),
      phase: first.phase,
      timedOut: first.timedOut,
      failures: first.failures,
      excerpt: first.excerpt,
      atoms,
    };
    // Without a version to compare with beforehand, show what the clean install brought in.
    if (atoms.some((atom) => atom.change.install && !atom.drift) && first.phase === 'test') {
      cause.packages = experiment.installedDiff().slice(0, 6);
    }
    return cause;
  };
  const settled = () => causes.some((cause) => cause.proven && cause.matchesCi !== false);

  try {
    onProgress(`running "${ci.command}" with nothing changed`);
    const [baseline] = await control([], 1);
    if (baseline.skipped) throw new UsageError(baseline.skipped);
    if (baseline.failed && NOT_FOUND.test(baseline.output)) {
      throw new UsageError(`"${ci.command}" cannot start on this machine:\n  ${baseline.output.trim().split('\n')[0]}\nInstall what is missing, or pass a command that works here: why-red -- <test command>`);
    }
    if (baseline.failed) {
      const [, second] = await control([], 2);
      return result(second.failed ? 'fails_locally' : 'flaky', {
        baseline: { runs: 2, passed: second.failed ? 0 : 1 },
        failures: baseline.failures, excerpt: baseline.excerpt, matchesCi: matchesCi(baseline.failures, log),
      });
    }
    // A hang is a result too, so do not wait the full limit for a suite that takes seconds.
    experiment.timeoutMs = Math.min(limitMs, Math.max(60_000, baseline.ms * 10));

    const usable = [];
    for (const group of groups.filter((entry) => entry.kind !== 'order')) {
      const skipped = new Set();
      let failedHere = false;
      for (const alternative of group.alternatives) {
        let rest = alternative;
        for (let round = 0; round < 3 && rest.length && experiment.runs < maxRuns; round++) {
          onProgress(`trying ${group.kind}: ${rest.length === 1 ? `${rest[0].label} ${rest[0].ci}` : `${rest.length} differences together`}`);
          const outcome = await attempt(rest);
          if (outcome.skipped) skipped.add(outcome.skipped);
          if (!outcome.failed) break;
          failedHere = true;
          const minimal = await shrink(rest);
          const cause = await confirm(group.kind, minimal);
          if (cause) causes.push(cause);
          rest = rest.filter((atom) => !minimal.includes(atom));
        }
        if (failedHere || (options.first && settled())) break;
      }
      tried.push({ kind: group.kind, result: failedHere ? 'fails' : skipped.size ? 'skipped' : 'passes', reason: [...skipped].join('; ') || undefined, differences: group.alternatives.flat().length });
      for (const reason of skipped) notes.push(`Not tested (${group.kind}): ${reason}`);
      if (!skipped.size) usable.push(...group.alternatives[0]);
      if (options.first && settled()) break;
    }

    if (!causes.length && usable.length > 1 && experiment.runs < maxRuns) {
      onProgress('trying every difference together');
      const outcome = await attempt(usable);
      const cause = outcome.failed ? await confirm('combination', await shrink(usable)) : null;
      if (cause) causes.push(cause);
      tried.push({ kind: 'combination', result: outcome.failed ? 'fails' : 'passes', differences: usable.length });
    }

    const order = groups.find((group) => group.kind === 'order');
    if (order && !settled()) {
      let hit = null;
      for (const alternative of order.alternatives) {
        onProgress(`trying order: ${alternative[0].ci}`);
        if ((await attempt(alternative)).failed) {
          hit = alternative;
          break;
        }
      }
      tried.push({ kind: 'order', result: hit ? 'fails' : 'passes', differences: order.alternatives.length });
      if (hit) {
        const cause = await confirm('order', hit);
        // CI's order is unknown, so this only shows a weakness unless the same test failed there.
        cause.suspect = cause.matchesCi !== true;
        if (order.runner === 'pytest') await narrowOrder(cause, experiment, sandbox, attempt, () => experiment.runs >= maxRuns, onProgress);
        causes.push(cause);
      }
    }

    const plain = controls.get('') ?? [];
    const baselineSummary = { runs: plain.length, passed: plain.filter((outcome) => !outcome.failed).length };
    if (baselineSummary.passed < baselineSummary.runs) {
      const bad = plain.find((outcome) => outcome.failed);
      return result('flaky', { baseline: baselineSummary, failures: bad.failures, excerpt: bad.excerpt });
    }
    if (experiment.runs >= maxRuns) notes.push(`Stopped searching after ${experiment.runs} runs (--max-runs).`);
    causes.sort((a, b) => score(b) - score(a));
    const relevant = causes.filter((cause) => cause.matchesCi !== false);
    const verdict = relevant.some((cause) => !cause.suspect) ? 'found' : relevant.length ? 'possible' : 'not_reproduced';
    return result(verdict, { baseline: baselineSummary });
  } finally {
    process.removeListener('SIGINT', stop);
    sandbox.dispose();
  }
}

const score = (cause) => (cause.matchesCi ? 4 : 0) + (cause.proven ? 2 : 0) + (cause.suspect ? 0 : 1);

/** pytest accepts tests in any order, so name the exact test that breaks another one. */
async function narrowOrder(cause, experiment, sandbox, attempt, spent, onProgress) {
  const { order } = await attempt(cause.atoms);
  const victim = order?.failed.find((name) => order.ran.includes(name));
  if (!victim) return;
  onProgress(`narrowing down what breaks ${victim}`);
  let files = 0;
  const fails = async (names) => {
    if (spent()) return null;
    const file = path.join(sandbox.base, `wanted-${experiment.runs}-${files++}.json`);
    fs.writeFileSync(file, JSON.stringify([...names, victim]));
    const outcome = await experiment.run([{ id: 'order', change: { order: `file:${file}` } }]);
    return Boolean(outcome.order?.failed.includes(victim));
  };
  if (await fails([])) {
    cause.pollution = { victim, polluters: [], alone: true };
    return;
  }
  const before = order.ran.slice(0, order.ran.indexOf(victim));
  if (!before.length || !(await fails(before))) return;
  const polluters = await ddmin(before, fails);
  if (polluters.length <= 5) cause.pollution = { victim, polluters, alone: false };
}
