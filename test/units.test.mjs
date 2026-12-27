import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ddmin } from '../src/ddmin.mjs';
import { casing, detectRunner, pythonDrift, timezone } from '../src/differences.mjs';
import { failingTests, parseCiLog } from '../src/log.mjs';
import { withEnv } from '../src/report.mjs';
import { pickNode, satisfies } from '../src/runtimes.mjs';
import { describeStep, expandMatrix, findTestSteps, splitAssignments } from '../src/workflow.mjs';

test('ddmin finds every pair that must stay together', async () => {
  const items = Array.from({ length: 40 }, (_, i) => i);
  for (const wanted of [[3], [0, 39], [7, 8, 30]]) {
    const result = await ddmin(items, async (subset) => wanted.every((item) => subset.includes(item)));
    assert.deepEqual(result, wanted);
  }
});

test('matrix: axes, exclude and include', () => {
  assert.deepEqual(expandMatrix({ matrix: { node: [20, 22], os: ['a', 'b'], exclude: [{ node: 20, os: 'b' }], include: [{ node: 22, os: 'a', extra: 1 }, { node: 24, os: 'a' }] } }),
    [{ node: 20, os: 'a' }, { node: 22, os: 'a', extra: 1 }, { node: 22, os: 'b' }, { node: 24, os: 'a' }]);
  assert.deepEqual(expandMatrix(undefined), [{}]);
});

test('an install line that mentions pytest is not the test step', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-workflow-'));
  try {
    fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), [
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: python -m pip install pytest',
      '      - run: npm test',
      '',
    ].join('\n'));
    const { steps } = findTestSteps(root);
    assert.deepEqual(steps.map((entry) => entry.step.run), ['npm test']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('reads env levels, matrix rows, install and build lines from a workflow', () => {
  const step = { run: 'npm ci\nMODE="full" npm test -- --ci', env: { B: 'step', KEY: '${{ secrets.KEY }}' } };
  const ci = describeStep({
    root: '.', file: 'ci.yml', jobId: 'test', step, index: 2,
    doc: { env: { A: 1, B: 'top' } },
    job: { 'runs-on': '${{ matrix.os }}', strategy: { matrix: { os: ['windows-latest', 'ubuntu-latest'], node: [20, 22] } } },
    before: [{ uses: 'actions/setup-node@v6', with: { 'node-version': '${{ matrix.node }}' } }, { run: 'npm run build\nsudo apt-get install -y jq' }],
  }, { jobName: 'test (ubuntu-latest, 22)' });
  assert.equal(ci.command, 'npm test -- --ci');
  assert.deepEqual(ci.env, { A: '1', B: 'step', MODE: 'full' });
  assert.deepEqual(ci.unresolved, ['KEY']);
  assert.deepEqual(ci.runtimes.node, ['22']);
  assert.equal(ci.runsOn, 'ubuntu-latest');
  assert.deepEqual([ci.install, ci.build], [['npm ci'], ['npm run build']]);
  assert.ok(ci.notes.some((note) => note.includes('apt-get')));
});

test('leading assignments', () => {
  assert.deepEqual(splitAssignments(`A=1 B="two words" C='x' npm test`), { env: { A: '1', B: 'two words', C: 'x' }, command: 'npm test' });
  assert.deepEqual(splitAssignments('npm test A=1'), { env: {}, command: 'npm test A=1' });
});

test('failing test names from each runner', () => {
  const cases = {
    'FAILED tests/test_a.py::TestX::test_y[a b] - AssertionError: no': 'tests/test_a.py::TestX::test_y[a b]',
    'ERROR tests/test_a.py - ImportError': 'tests/test_a.py',
    ' FAIL  src/a.test.ts > math > adds': 'src/a.test.ts > math > adds',
    '  ● math › adds': 'math › adds',
    '  ✖ adds (1.52ms)': 'adds',
    '    not ok 2 - adds # TODO later': 'adds',
    'FAIL: test_y (tests.test_a.TestX.test_y)': 'test_y (tests.test_a.TestX.test_y)',
  };
  for (const [line, name] of Object.entries(cases)) assert.deepEqual(failingTests(line), [name]);
  assert.deepEqual(failingTests('\u001b[31mFAIL\u001b[39m src/a.test.js\n  ● math › adds\n  ● math › adds'), ['math › adds']);
  assert.deepEqual(failingTests('✔ adds\nok 1 - adds'), []);
});

test('facts from a GitHub Actions log, in both download formats', () => {
  const lines = ['Image: ubuntu-24.04', '##[group]Environment details', 'node: v22.11.0', '##[endgroup]', '##[group]Run npm test', 'npm test', 'shell: /usr/bin/bash -e {0}', 'env:', '  MODE: fast', '  TOKEN: ***', '  PIP_CACHE: /x', '##[endgroup]', '✖ adds (1ms)'];
  const stamp = '2026-12-01T10:00:00.1234567Z ';
  for (const prefix of [stamp, `test\tRun npm test\t${stamp}`]) {
    const facts = parseCiLog(lines.map((line) => prefix + line).join('\n'));
    assert.deepEqual(facts, { env: { MODE: 'fast' }, image: 'ubuntu-24.04', node: '22.11.0', python: null, failures: ['adds'] });
  }
});

test('node versions', () => {
  const releases = [{ version: 'v25.1.0', lts: false }, { version: 'v24.3.0', lts: 'Krypton' }, { version: 'v22.9.0', lts: 'Jod' }, { version: 'v22.1.0', lts: false }];
  const picks = { 22: '22.9.0', '22.x': '22.9.0', '22.1': '22.1.0', 'v22.1.0': '22.1.0', 'lts/*': '24.3.0', 'lts/jod': '22.9.0', latest: '25.1.0', '^22.1.0': '22.9.0', '~22.1.0': '22.1.0', '>=20': '25.1.0', '>=20 <23': null };
  for (const [spec, version] of Object.entries(picks)) assert.equal(pickNode(spec, releases), version, spec);
  assert.ok(satisfies('24.1.0', '24') && satisfies('24.1.0', '24.x') && !satisfies('24.1.0', '2') && !satisfies('3.12.1', '3.1'));
});

test('time zones that mean UTC are not a difference', () => {
  assert.equal(timezone({ env: {} }, 'Etc/UTC'), null);
  assert.equal(timezone({ env: { TZ: 'Asia/Tokyo' } }, 'Asia/Tokyo'), null);
  assert.equal(timezone({ env: {} }, 'Europe/London').alternatives[0][0].ci, 'UTC');
});

test('case mismatches in imports and paths, and nothing else', () => {
  const repo = { committed: ['src/button.js', 'src/util/index.ts', 'src/Page.tsx', 'test/fixtures/User.json', 'README.md'] };
  const find = (file, text) => (casing(repo, { runsOn: 'ubuntu-latest' }, [{ file, text }])?.alternatives[0] ?? []).map((atom) => atom.change.casing.literal);
  assert.deepEqual(find('src/a.js', "import b from './Button';"), ["'./Button'"]);
  assert.deepEqual(find('src/a.js', "import b from './button.js';\nimport u from './util';\nimport p from './Page.js';\nimport react from 'React';"), []);
  assert.deepEqual(find('src/a.js', 'require("./Util")'), ['"./Util"']);
  assert.deepEqual(find('test/a.py', "open(os.path.join(HERE, 'fixtures', 'user.json'))"), ["'user.json'"]);
  assert.deepEqual(find('test/a.py', "name = 'user.json'"), []);
  assert.equal(casing(repo, { runsOn: 'windows-latest' }, [{ file: 'src/a.js', text: "import b from './Button';" }]), null);
});

test('test runner behind npm scripts', () => {
  assert.deepEqual(detectRunner('npm test', { test: 'npm run lint && npm run unit', unit: 'vitest run' }), { runner: 'vitest', forward: ' --' });
  assert.deepEqual(detectRunner('yarn test', { test: 'jest' }), { runner: 'jest', forward: '' });
  assert.equal(detectRunner('npm test', { test: 'npm test' }), null);
  assert.equal(detectRunner('make test'), null);
});

test('pinned and unpinned python requirements', () => {
  assert.deepEqual(pythonDrift('.', '.', ['pip install pytest "requests[socks]==2.0.0" -c limits.txt'], { requests: '1.0.0' }),
    { drift: [{ name: 'requests', local: '1.0.0', ci: '2.0.0' }], unpinned: 1 });
  assert.deepEqual(pythonDrift('.', '.', ['pip install -e .', 'npm ci'], {}), { drift: [], unpinned: 0 });
});

test('commands that set variables, for both shells', () => {
  assert.equal(withEnv('npm test', { A: 'x y', TZ: 'UTC' }, ['B'], false), "env -u B A='x y' TZ=UTC npm test");
  assert.equal(withEnv('npm test', { TZ: 'UTC' }, ['B'], true), "$env:TZ='UTC'; $env:B=$null; npm test");
});

test('a test command that comes from the matrix', () => {
  const ci = describeStep({
    root: '.', file: 'ci.yml', jobId: 'quality', step: { run: 'pnpm run ${{ matrix.task }}' }, index: 0, doc: {}, before: [],
    job: { 'runs-on': 'ubuntu-latest', strategy: { matrix: { task: ['lint', 'test-edge'] } } },
  });
  assert.equal(ci.command, 'pnpm run test-edge');
});
