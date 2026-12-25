const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const TIMESTAMP = /^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/;

export const stripAnsi = (text) => text.replace(ANSI, '');

/** Remove colour codes, timestamps and the "job<TAB>step<TAB>" prefix `gh run view --log` adds. */
export function cleanLog(text) {
  return stripAnsi(text)
    .split(/\r?\n/)
    .map((line) => {
      const parts = line.split('\t');
      const body = parts.length >= 3 && TIMESTAMP.test(parts[2]) ? parts.slice(2).join('\t') : line;
      return body.replace(TIMESTAMP, '');
    });
}

const normalise = (name) =>
  name
    .replace(/\s+\(?\d+(\.\d+)?\s*m?s\)?$/, '')
    .replace(/\\/g, '/')
    .replace(/\s+/g, ' ')
    .trim();

/** Names of failing tests found in runner output (node:test, vitest, jest, mocha, pytest, unittest). */
export function failingTests(text) {
  const names = new Set();
  const found = [];
  for (const line of cleanLog(text)) {
    const match =
      /^FAILED (\S+::.+?)(?: - .*)?$/.exec(line) ?? // pytest summary
      /^ERROR (\S+\.py(?:::\S+)?)(?: - .*)?$/.exec(line) ?? // pytest collection error
      /^\s*FAIL\s+(\S+ > .+)$/.exec(line) ?? // vitest
      /^\s*FAIL\s+(\S+\.[cm]?[jt]sx?)(?:\s.*)?$/.exec(line) ?? // jest or vitest, whole file
      /^\s*● (?!Console|Test suite failed)(.+)$/.exec(line) ?? // jest
      /^\s*✖ (?!failing tests)(.+)$/.exec(line) ?? // node:test spec
      /^\s*not ok \d+ - (.+?)(?: # .*)?$/.exec(line) ?? // node:test tap
      /^(?:FAIL|ERROR): (\S+ \(.+\))$/.exec(line); // unittest
    if (!match) continue;
    const name = normalise(match[1]);
    if (name && !names.has(name)) {
      names.add(name);
      found.push(name);
    }
  }
  // A failing file or suite adds nothing once a test inside it is listed.
  const detailed = found.filter((name) => !/^\S+\.[cm]?[jt]sx?$/.test(name));
  return detailed.length ? detailed : found;
}

/** Lines that say what went wrong, for the runners failingTests() knows. */
const EXPLAINS = /^E\s{2,}|^\s*(\w*Error\b|error: |npm error|ERROR:|Cannot find|Expected|Received|\+ actual)/;
/** Frames inside the runtime or runner, and test counters. */
const NOISE = /\(?node:[\w/]+:\d+|node_modules[\\/]|^\s*at async (Promise|Suite|Test)\b|^\s*(Test Files|Tests|Start at|Duration|Test Suites:|Tests:|Snapshots:|Time:|Ran all test suites)\s|^⎯+|^[#ℹ] (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|^\s*(generatedMessage|operator|diff|failureType|location|code|actual|expected|name|stack|duration_ms): |^\s*(\}|\.\.\.|1\.\.\d+)$/;

/** The few lines of output that explain the first failure. */
export function failureExcerpt(text, limit = 8) {
  const all = cleanLog(text);
  const useful = all.filter((line) => line.trim() && !NOISE.test(line));
  const index = useful.findIndex((line) => EXPLAINS.test(line));
  return useful
    .slice(index === -1 ? -limit : index)
    .slice(0, limit)
    .map((line) => (line.length > 200 ? `${line.slice(0, 200)}…` : line));
}

/** Facts about the CI machine that its log states outright. */
export function parseCiLog(text) {
  const lines = cleanLog(text);
  const joined = lines.join('\n');
  const env = {};
  const commands = [];
  let runs = null;
  let inEnv = false;
  for (const line of lines) {
    const start = /^##\[group\]Run (.+)$/.exec(line);
    if (start) {
      runs = { command: start[1].trim(), env: {} };
      commands.push(runs);
      inEnv = false;
    } else if (/^##\[endgroup\]/.test(line)) {
      runs = null;
      inEnv = false;
    } else if (runs && /^env:\s*$/.test(line)) {
      inEnv = true;
    } else if (runs && inEnv) {
      const pair = /^ {2}([A-Za-z_]\w*): ?(.*)$/.exec(line);
      if (pair) runs.env[pair[1]] = pair[2];
    }
  }
  const last = commands.findLast?.((entry) => Object.keys(entry.env).length) ?? commands.at(-1);
  for (const [key, value] of Object.entries(last?.env ?? {})) {
    // "***" is a masked secret, and tool paths only exist on the runner.
    if (!value.includes('***') && !/(_HOME|ROOT_DIR|Location|_PATH|_CACHE)$|^PATH$/i.test(key)) env[key] = value;
  }
  return {
    env,
    image: /^\s*Image: (\S+)/m.exec(joined)?.[1] ?? null,
    node: /^node: v?(\d+\.\d+\.\d+)/m.exec(joined)?.[1] ?? null,
    python: /Successfully set up C?Py\w* \((\d+\.\d+\.\d+)/.exec(joined)?.[1] ?? null,
    failures: failingTests(text),
  };
}
