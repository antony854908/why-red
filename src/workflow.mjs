import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';

const TEST_COMMAND =
  /(^|[\s;&|/])(pytest|vitest|jest|mocha|ava|tox|unittest)\b|\bnode\s+(\S+\s+)*--test\b|\b(npm|pnpm|yarn|bun)\s+(run\s+)?(t|test)([:-]\S+)?(\s|$)/m;
const INSTALL_LINE =
  /^(npm\s+(ci|i|install|clean-install)|yarn(\s+install)?|pnpm\s+(i|install)|(python3?\s+-m\s+)?pip3?\s+install|uv\s+(sync|pip\s+install))(\s|$)/;
const BUILD_LINE =
  /^((npm|pnpm|yarn|bun)\s+(run\s+)?(build|compile|generate|codegen|prebuild)(:\S+)?|npx\s+tsc|tsc)(\s|$)/;

const asMap = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

/** Replace ${{ matrix.x }} and ${{ env.X }}. Returns null if anything else is left. */
export function substitute(text, { matrix = {}, env = {} } = {}) {
  const out = String(text).replace(/\$\{\{\s*(.*?)\s*\}\}/g, (whole, expression) => {
    const match = /^(matrix|env)\.([\w-]+)$/.exec(expression);
    const value = match && (match[1] === 'matrix' ? matrix : env)[match[2]];
    return value === undefined || value === null || typeof value === 'object' ? whole : String(value);
  });
  return out.includes('${{') ? null : out;
}

/** Every combination a job's matrix produces (at least one, possibly empty). */
export function expandMatrix(strategy) {
  const matrix = asMap(asMap(strategy).matrix);
  const axes = Object.entries(matrix).filter(
    ([key, value]) => key !== 'include' && key !== 'exclude' && Array.isArray(value),
  );
  let combos = [{}];
  for (const [key, values] of axes) {
    combos = combos.flatMap((combo) => values.map((value) => ({ ...combo, [key]: value })));
  }
  const matches = (combo, rule) =>
    Object.entries(asMap(rule)).every(([key, value]) => combo[key] === value);
  if (Array.isArray(matrix.exclude)) {
    combos = combos.filter((combo) => !matrix.exclude.some((rule) => matches(combo, rule)));
  }
  if (Array.isArray(matrix.include)) {
    for (const extra of matrix.include.map(asMap)) {
      const shared = Object.fromEntries(
        Object.entries(extra).filter(([key]) => axes.some(([axis]) => axis === key)),
      );
      const targets = axes.length ? combos.filter((combo) => matches(combo, shared)) : [];
      if (targets.length) targets.forEach((combo) => Object.assign(combo, extra));
      else combos.push({ ...extra });
    }
    if (!axes.length) combos = combos.filter((combo) => Object.keys(combo).length);
  }
  return combos.length ? combos : [{}];
}

const lines = (script) =>
  String(script)
    .replace(/\\\r?\n\s*/g, ' ')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

/** Split `A=1 B="two" npm test` into its assignments and the command. */
export function splitAssignments(command) {
  const env = {};
  let rest = command.trim();
  for (;;) {
    const match = /^([A-Za-z_]\w*)=("[^"$`]*"|'[^']*'|[^\s"'$`]*)\s+(?=\S)/.exec(rest);
    if (!match) return { env, command: rest };
    env[match[1]] = match[2].replace(/^(["'])(.*)\1$/, '$2');
    rest = rest.slice(match[0].length);
  }
}

function versionFromFile(root, file) {
  if (!file || file.endsWith('.toml')) return null; // a range there does not say which version CI picks
  let text;
  try {
    text = fs.readFileSync(path.join(root, file), 'utf8');
  } catch {
    return null;
  }
  if (path.basename(file) === 'package.json') {
    const pkg = JSON.parse(text);
    return pkg.volta?.node ?? pkg.engines?.node ?? null;
  }
  if (path.basename(file) === '.tool-versions') {
    return /^(?:nodejs|python)\s+(\S+)/m.exec(text)?.[1] ?? null;
  }
  return text.trim().split(/\s/)[0] || null;
}

/** Whether a step runs tests for a matrix row, such as `npm run ${{ matrix.task }}`. */
const runsTests = (step, matrix) =>
  lines(step.run).some((line) => {
    // `python -m pip install pytest` installs the runner, it does not run tests.
    if (INSTALL_LINE.test(line)) return false;
    const resolved = substitute(line, { matrix }) ?? line;
    return !INSTALL_LINE.test(resolved) && TEST_COMMAND.test(resolved);
  });

/** All steps in the repository's workflows that run tests, best candidate first. */
export function findTestSteps(root) {
  const dir = path.join(root, '.github', 'workflows');
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((file) => /\.ya?ml$/.test(file)).sort();
  } catch {
    return { steps: [], errors: [] };
  }
  const steps = [];
  const errors = [];
  for (const file of files) {
    let doc;
    try {
      doc = asMap(parse(fs.readFileSync(path.join(dir, file), 'utf8')));
    } catch (error) {
      errors.push(`${file}: ${String(error.message).split('\n')[0]}`);
      continue;
    }
    for (const [jobId, rawJob] of Object.entries(asMap(doc.jobs))) {
      const job = asMap(rawJob);
      const list = Array.isArray(job.steps) ? job.steps.map(asMap) : [];
      list.forEach((step, index) => {
        if (!step.run || !expandMatrix(job.strategy).some((row) => runsTests(step, row))) return;
        steps.push({ root, file, doc, jobId, job, step, index, before: list.slice(0, index) });
      });
    }
  }
  const rank = ({ file, jobId, step }) =>
    (/test|unit/i.test(jobId) ? 0 : 2) +
    (/^(ci|test|tests|main|build)\b/i.test(file) ? 0 : 1) +
    (/e2e|integration|smoke|test[:-](types?|dts)|typecheck|lint/i.test(`${jobId} ${step.name ?? ''} ${step.run}`) ? 4 : 0);
  steps.sort((a, b) => rank(a) - rank(b));
  return { steps, errors };
}

/** Pick the matrix row a GitHub job name such as "test (20, ubuntu-latest)" refers to. */
function rowForJobName(combos, jobName) {
  const inside = /\(([^)]*)\)\s*$/.exec(jobName ?? '')?.[1];
  if (!inside) return null;
  const values = inside.split(',').map((value) => value.trim());
  return combos.find((combo) => {
    const own = Object.values(combo).map(String);
    return values.every((value) => own.includes(value));
  });
}

/**
 * Turn one workflow step into what CI does:
 * command, environment, runtime versions, install and build commands.
 */
export function describeStep(found, { jobName } = {}) {
  const { root, file, doc, jobId, job, step, before } = found;
  const combos = expandMatrix(job.strategy).filter((combo) => runsTests(step, combo));
  const isLinux = (combo) => /ubuntu|linux/i.test(substitute(job['runs-on'] ?? '', { matrix: combo }) ?? '');
  const named = rowForJobName(combos, jobName);
  const row = named ?? combos.find(isLinux) ?? combos[0];
  const rows = named ? [named] : combos;
  const notes = [];

  const env = {};
  const unresolved = [];
  for (const level of [doc.env, job.env, step.env]) {
    for (const [key, value] of Object.entries(asMap(level))) {
      const text = value === null ? '' : substitute(value, { matrix: row, env });
      if (text === null) {
        unresolved.push(key);
        delete env[key];
      } else {
        env[key] = text;
      }
    }
  }

  const testLines = lines(step.run).filter((line) => !INSTALL_LINE.test(line));
  const first = testLines.findIndex((line) => runsTests({ run: line }, row));
  const testLine = testLines[first] ?? testLines[0];
  if (testLines.length > 1) {
    notes.push(`The CI step has ${testLines.length} commands. Only the test command is used.`);
  }
  const resolved = substitute(testLine, { matrix: row, env });
  const split = splitAssignments(resolved ?? testLine);
  Object.assign(env, split.env);

  const runtimes = { node: [], python: [] };
  const install = [];
  const build = [];
  for (const earlier of before) {
    const uses = String(earlier.uses ?? '');
    const kind = /^actions\/setup-(node|python)@/.exec(uses)?.[1];
    if (kind) {
      const inputs = asMap(earlier.with);
      const versions = inputs[`${kind}-version`] !== undefined
        ? rows.map((combo) => substitute(inputs[`${kind}-version`], { matrix: combo }))
        : [versionFromFile(root, String(inputs[`${kind}-version-file`] ?? ''))];
      runtimes[kind] = [...new Set(versions.filter(Boolean))];
    }
    if (!earlier.run) continue;
    const kept = lines(substitute(earlier.run, { matrix: row, env }) ?? earlier.run);
    for (const line of kept) {
      if (line.includes('${{')) notes.push(`Not reproduced, needs values only CI has: ${line}`);
      else if (INSTALL_LINE.test(line)) install.push(line);
      else if (BUILD_LINE.test(line)) build.push(line);
      else notes.push(`CI also runs this before the tests, why-red does not: ${line}`);
    }
  }
  install.push(...lines(step.run).filter((line) => INSTALL_LINE.test(line)));
  if (job.services) {
    notes.push(`CI starts services (${Object.keys(asMap(job.services)).join(', ')}). why-red does not compare those.`);
  }
  if (unresolved.length) {
    notes.push(`Values that come from secrets or expressions were not compared: ${unresolved.join(', ')}`);
  }

  const runsOn = substitute([job['runs-on'] ?? ''].flat().join(' '), { matrix: row }) ?? 'unknown';
  const directory =
    step['working-directory'] ??
    asMap(asMap(job.defaults).run)['working-directory'] ??
    asMap(asMap(doc.defaults).run)['working-directory'] ??
    '.';

  return {
    file,
    job: jobId,
    step: step.name ?? testLine,
    command: split.command,
    commandResolved: resolved !== null,
    directory: substitute(directory, { matrix: row, env }) ?? '.',
    runsOn,
    env,
    unresolved,
    runtimes,
    install,
    build,
    notes,
  };
}
