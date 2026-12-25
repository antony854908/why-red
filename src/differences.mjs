import fs from 'node:fs';
import path from 'node:path';
import { pythonPackages, satisfies } from './runtimes.mjs';

const SOURCE = /\.([cm]?[jt]sx?|vue|svelte|py)$/;
const MAX_SOURCE = 512 * 1024;
const ORDER_SEEDS = [1, 2, 3];

/** Present on every machine, or set by the shell rather than by the developer. */
const COMMON_ENV =
  /^(PATH|HOME|USER|USERNAME|LOGNAME|PWD|OLDPWD|SHELL|TERM|LANG|LC_\w+|TMPDIR|TEMP|TMP|TZ|CI|EDITOR|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|PROGRAMFILES|HOMEDRIVE|HOMEPATH|NODE_OPTIONS|VIRTUAL_ENV|(GITHUB|RUNNER|INPUT|npm)_\w+)$/i;

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

export function readSources(repo) {
  const sources = [];
  for (const file of repo.tracked) {
    if (!SOURCE.test(file)) continue;
    const full = path.join(repo.root, file);
    try {
      if (fs.statSync(full).size <= MAX_SOURCE) sources.push({ file, text: fs.readFileSync(full, 'utf8') });
    } catch {
      // Deleted locally. The checkout comparison covers that.
    }
  }
  return sources;
}

// ---------------------------------------------------------------- time zone

export function timezone(ci, localZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const zone = ci.env.TZ ?? 'UTC';
  const utc = /^(Etc\/)?(UTC|GMT|Universal|Zulu)$/;
  if (localZone === zone || (utc.test(localZone) && utc.test(zone))) return null;
  return {
    kind: 'timezone',
    alternatives: [[{
      id: 'timezone', label: 'Time zone', local: localZone, ci: zone,
      change: { set: { TZ: zone } },
      fix: 'Compare moments in UTC, or pass an explicit time zone where the code formats or splits dates.',
    }]],
  };
}

// ---------------------------------------------------------------- environment variables

export function environment(ci, env, sources) {
  const atoms = [];
  const expected = { CI: 'true', GITHUB_ACTIONS: 'true', ...ci.env };
  delete expected.TZ;
  for (const [key, value] of Object.entries(expected)) {
    if (env[key] === value) continue;
    atoms.push({
      id: `env:${key}`, label: `Environment variable ${key}`,
      // A local value may be a secret, so it is never printed.
      local: env[key] === undefined ? 'not set' : 'set to another value',
      ci: value === '' ? 'empty' : value,
      change: { set: { [key]: value } },
      fix: `Make the code or test behave the same with ${key}=${value || "''"}, or set ${key} inside the test.`,
    });
  }
  const names = new Set();
  const uses = /process\.env\.(\w+)|process\.env\[["'](\w+)["']\]|import\.meta\.env\.(\w+)|environ\[["'](\w+)["']\]|(?:environ\.get|getenv)\(\s*["'](\w+)["']/g;
  for (const { text } of sources) {
    for (const match of text.matchAll(uses)) names.add(match.slice(1).find(Boolean));
  }
  for (const key of names) {
    if (env[key] === undefined || key in expected || COMMON_ENV.test(key) || ci.unresolved.includes(key)) continue;
    atoms.push({
      id: `env:${key}`, label: `Environment variable ${key}`, local: 'set', ci: 'not set',
      change: { unset: [key] },
      fix: `Add ${key} to the workflow's env, or give the test its own value.`,
    });
  }
  return atoms.length ? { kind: 'env', alternatives: [atoms] } : null;
}

// ---------------------------------------------------------------- file name case

export function casing(repo, ci, sources) {
  if (/windows|macos/i.test(ci.runsOn)) return null;
  const names = new Set(repo.committed);
  for (const file of repo.committed) {
    for (let dir = path.posix.dirname(file); dir !== '.' && !names.has(dir); dir = path.posix.dirname(dir)) names.add(dir);
  }
  const lower = new Map([...names].map((name) => [name.toLowerCase(), name]));
  const baseNames = new Map([...names].map((name) => [path.posix.basename(name).toLowerCase(), name]));
  const exactBases = new Set([...names].map((name) => path.posix.basename(name)));

  const variants = (target) => {
    const list = [target];
    for (const ext of ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '.json', '.vue', '.svelte']) list.push(target + ext);
    for (const ext of ['js', 'mjs', 'ts', 'jsx', 'tsx']) list.push(`${target}/index.${ext}`);
    const swapped = /^(.*)\.([cm]?)js(x?)$/.exec(target);
    if (swapped) list.push(`${swapped[1]}.${swapped[2]}ts${swapped[3]}`, `${swapped[1]}.tsx`);
    return list;
  };
  const mentionsPath =
    /\b(import|export|require|from|join|resolve|Path|URL|mock|glob|\w*(read|open|load|exists|stat|fixture)\w*)\b/i;
  const literal = /(["'`])((?:\.{1,2}\/)*[\w@.-]+(?:\/[\w@.-]+)*)\1/g;

  const atoms = [];
  for (const { file, text } of sources) {
    const dir = path.posix.dirname(file);
    text.split('\n').forEach((line, index) => {
      if (!mentionsPath.test(line)) return;
      for (const [quoted, , value] of line.matchAll(literal)) {
        const hasFolder = value.includes('/');
        if (!hasFolder && !/\.\w+$/.test(value)) continue;
        const bases = value.startsWith('.') ? [dir] : [dir, '.'];
        const targets = bases
          .map((base) => path.posix.normalize(path.posix.join(base, value)))
          .filter((target) => !target.startsWith('..'))
          .flatMap(variants);
        if (targets.some((target) => names.has(target))) continue;
        let actual = targets.map((target) => lower.get(target.toLowerCase())).find(Boolean);
        // join(dir, 'fixtures', 'User.json') hides the folder, so compare the file name alone.
        if (!actual && !hasFolder && !exactBases.has(value)) actual = baseNames.get(value.toLowerCase());
        if (!actual) continue;
        atoms.push({
          id: `case:${file}:${index + 1}`, label: `File name case at ${file}:${index + 1}`,
          local: `finds ${quoted}`, ci: `only ${actual} exists`,
          change: { casing: { file, literal: quoted } },
          fix: `Write the path exactly as git has it: ${actual}`,
        });
      }
    });
  }
  return atoms.length ? { kind: 'case', alternatives: [atoms] } : null;
}

// ---------------------------------------------------------------- files CI does not have

export function checkout(repo) {
  if (!repo.changes.length) return null;
  const text = {
    untracked: ['exists', 'not in git', (file) => `Commit it: git add ${file}`],
    ignored: ['exists', 'ignored by git', (file) => `Create ${file} in the workflow, commit a sample, or stop needing it in tests.`],
    modified: ['edited', 'last committed version', (file) => `Commit your change to ${file}.`],
    deleted: ['deleted', 'still in git', (file) => `Commit the deletion of ${file}.`],
  };
  return {
    kind: 'checkout',
    alternatives: [repo.changes.map((change) => ({
      id: `file:${change.path}`, label: `File ${change.path}`,
      local: text[change.type][0], ci: text[change.type][1],
      change: { checkout: change },
      fix: text[change.type][2](change.path),
    }))],
  };
}

// ---------------------------------------------------------------- installed packages

export function nearest(root, directory, file) {
  for (let dir = path.join(root, directory); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, file))) return dir;
    if (dir === root || dir === path.dirname(dir)) return null;
  }
}

/**
 * { "node_modules/x": version } for the top level of node_modules, links to workspaces left out.
 * npm's own node_modules/.package-lock.json is not used: `npm install --package-lock-only`
 * updates it without touching the installed files.
 */
export function installedNodePackages(dir) {
  const found = {};
  const read = (relative) => {
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(dir, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const key = `${relative}/${entry.name}`;
      if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
      if (entry.name.startsWith('@')) read(key);
      else found[key] = readJson(path.join(dir, key, 'package.json'))?.version;
    }
  };
  read('node_modules');
  return found;
}

/** Packages whose installed version is not the one in package-lock.json. */
export function nodeDrift(dir) {
  const lock = readJson(path.join(dir, 'package-lock.json'))?.packages;
  const pkg = readJson(path.join(dir, 'package.json')) ?? {};
  if (!lock) return null;
  const drift = [];
  const short = (key) => key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
  const installed = installedNodePackages(dir);
  for (const [key, want] of Object.entries(lock)) {
    if (!key.includes('node_modules/') || want.link) continue;
    const have = installed[key] ?? readJson(path.join(dir, key, 'package.json'))?.version;
    if (!have && (want.optional || want.devOptional || want.peer)) continue;
    if (want.version !== have) drift.push({ name: short(key), local: have ?? 'not installed', ci: want.version });
  }
  for (const [key, version] of Object.entries(installed)) {
    if (!lock[key]) drift.push({ name: short(key), local: version, ci: 'not in the lockfile' });
  }
  const root = lock[''] ?? {};
  for (const field of ['dependencies', 'devDependencies']) {
    const wanted = pkg[field] ?? {};
    const locked = root[field] ?? {};
    for (const name of new Set([...Object.keys(wanted), ...Object.keys(locked)])) {
      if (wanted[name] !== locked[name]) {
        drift.push({ name, local: `package.json: ${wanted[name] ?? 'absent'}`, ci: `lockfile: ${locked[name] ?? 'absent'}` });
      }
    }
  }
  return drift;
}

/** Pinned requirements that differ from what is installed, and requirements without a pin. */
export function pythonDrift(root, directory, commands, installed) {
  const drift = [];
  let unpinned = 0;
  const check = (requirement) => {
    const match = /^([A-Za-z0-9][\w.-]*)(?:\[[^\]]*\])?\s*(==\s*([\w.!+-]+))?/.exec(requirement);
    if (!match) return;
    const name = match[1].toLowerCase().replaceAll('_', '-');
    if (!match[3]) unpinned++;
    else if (installed[name] !== match[3]) drift.push({ name, local: installed[name] ?? 'not installed', ci: match[3] });
  };
  for (const command of commands) {
    const words = command.split(/\s+/);
    const start = words.indexOf('install') + 1;
    for (let i = start; start > 0 && i < words.length; i++) {
      if (words[i] === '-r' || words[i] === '--requirement') {
        const file = path.join(root, directory, words[++i] ?? '');
        if (!fs.existsSync(file)) continue;
        for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
          if (line.trim() && !/^\s*[#-]/.test(line)) check(line.trim());
        }
      } else if (/^(-f|--find-links|-i|--index-url|--extra-index-url|-c|--constraint)$/.test(words[i])) {
        i++;
      } else if (words[i] !== 'pip' && !/^[-.]/.test(words[i])) {
        check(words[i].replace(/^["']|["']$/g, ''));
      }
    }
  }
  return { drift, unpinned };
}

export const describeDrift = (drift, side) =>
  drift.slice(0, 4).map((entry) => `${entry.name} ${entry[side]}`).join(', ') +
  (drift.length > 4 ? ` and ${drift.length - 4} more` : '');

export function packages(repo, ci, ecosystem, python, env) {
  const atom = (local, ciText, fix, drift = false) => ({
    kind: 'install',
    alternatives: [[{
      id: 'install', label: 'Installed packages', local, ci: ciText, change: { install: true }, fix, drift,
    }]],
  });
  if (ecosystem === 'python') {
    if (!python || !ci.install.length) return null;
    const { drift, unpinned } = pythonDrift(repo.root, ci.directory, ci.install, pythonPackages(python.file, env));
    if (drift.length) {
      return atom(describeDrift(drift, 'local'), describeDrift(drift, 'ci'), 'Reinstall with the command CI uses, then fix the code for those versions.', true);
    }
    if (!unpinned) return null;
    return atom('installed earlier', `newest allowed (${unpinned} without a pinned version)`, 'Pin the versions, so CI and your machine install the same ones.');
  }
  const dir = nearest(repo.root, ci.directory, 'package.json');
  const pkg = dir && readJson(path.join(dir, 'package.json'));
  if (!pkg || !Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length) return null;
  const locked = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'].find((file) => nearest(repo.root, ci.directory, file));
  if (!locked) return atom('installed earlier', 'newest allowed (no lockfile)', 'Commit a lockfile.');
  const drift = nodeDrift(nearest(repo.root, ci.directory, locked));
  if (drift && !drift.length) return null;
  return drift
    ? atom(describeDrift(drift, 'local'), describeDrift(drift, 'ci'), 'Run the install command CI uses (npm ci), then update either the code or the lockfile.', true)
    : atom('installed earlier', `clean install from ${locked}`, 'Reinstall from the lockfile, then update either the code or the lockfile.');
}

// ---------------------------------------------------------------- runtime version

export function runtime(ci, ecosystem, localVersion) {
  const wanted = ci.runtimes[ecosystem].filter((spec) => !localVersion || !satisfies(localVersion, spec));
  if (!wanted.length || !localVersion) return null;
  const name = ecosystem === 'node' ? 'Node.js' : 'Python';
  return {
    kind: 'runtime',
    alternatives: wanted.map((spec) => [{
      id: `runtime:${spec}`, label: `${name} version`, local: localVersion, ci: spec,
      change: { runtime: { ecosystem, spec } },
      fix: `Use ${name} ${spec} locally, or avoid what that version does not support.`,
    }]),
  };
}

// ---------------------------------------------------------------- test order

/** Which runner a command ends up calling, following package.json scripts. */
export function detectRunner(command, scripts = {}, depth = 0) {
  const last = command.split(/&&|;/).at(-1).trim();
  const script = /^(npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)/.exec(last);
  if (script && depth < 5) {
    const name = script[2] === 't' ? 'test' : script[2];
    if (scripts[name]) {
      const inner = detectRunner(scripts[name], scripts, depth + 1);
      return inner && { ...inner, forward: script[1] === 'npm' ? ' --' : inner.forward };
    }
  }
  const runner =
    /\bpytest\b/.test(last) ? 'pytest'
    : /\bvitest\b/.test(last) ? 'vitest'
    : /\bjest\b/.test(last) ? 'jest'
    : /\bnode\b.*\s--test\b/.test(last) ? 'node'
    : null;
  return runner && { runner, forward: '' };
}

export function order(ci, scripts, nodeVersion) {
  const found = detectRunner(ci.command, scripts);
  if (!found) return null;
  const { runner, forward } = found;
  if (runner === 'node' && !(parseInt(nodeVersion, 10) >= 24)) return null;
  const atom = (name, change) => [{
    id: `order:${name}`, label: 'Test order', local: 'default order', ci: `another order (${name})`,
    change, fix: 'Make each test create and clean up its own state.',
  }];
  if (runner === 'pytest') {
    return {
      kind: 'order', runner,
      alternatives: ['reverse', ...ORDER_SEEDS.slice(0, 2).map((seed) => `shuffle:${seed}`)].map((name) => atom(name, { order: name })),
    };
  }
  return {
    kind: 'order', runner,
    alternatives: ORDER_SEEDS.map((seed) => atom(`seed ${seed}`,
      runner === 'vitest' ? { args: `${forward} --sequence.shuffle.files --sequence.shuffle.tests --sequence.seed=${seed}` }
      : runner === 'jest' ? { args: `${forward} --randomize --seed=${seed}` }
      : { nodeOptions: `--test-randomize --test-random-seed=${seed}` })),
  };
}
