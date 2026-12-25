import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { EXAMPLES } from '../examples/build.mjs';
import { bangkok, check, fingerprint, project, sandboxes } from './helpers.mjs';

const ci = (run, extra = '') => `on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
${extra}      - run: ${run}
`;
const pkg = (extra = {}) => JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test' }, ...extra });
const body = (code) => `import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
test('works', () => { ${code} });
`;

test('says not reproduced when nothing it can test matters', async (t) => {
  const dir = project(t, { committed: { 'package.json': pkg(), '.github/workflows/ci.yml': ci('npm test'), 'a.test.js': body('assert.ok(true);') } });
  const report = await check(dir);
  assert.equal(report.verdict, 'not_reproduced');
  assert.deepEqual(report.causes, []);
});

test('says so when the tests fail here as well', async (t) => {
  const dir = project(t, { committed: { 'package.json': pkg(), '.github/workflows/ci.yml': ci('npm test'), 'a.test.js': body('assert.equal(1, 2);') } });
  const report = await check(dir);
  assert.equal(report.verdict, 'fails_locally');
  assert.deepEqual(report.failures, ['works']);
});

test('calls a test flaky instead of blaming a difference', async (t) => {
  // Fails on every second run, whatever the settings are.
  const counter = path.join(path.dirname(project(t, { committed: { 'x': '' } })), 'counter');
  const code = `const f = ${JSON.stringify(counter)}; const n = fs.existsSync(f) ? Number(fs.readFileSync(f)) : 0; fs.writeFileSync(f, String(n + 1)); assert.equal(n % 2, 0);`;
  const dir = project(t, { committed: { 'package.json': pkg(), '.github/workflows/ci.yml': ci('npm test'), 'a.test.js': body(code) } });
  const report = await check(dir, { ...bangkok(), repeat: 3 });
  assert.equal(report.verdict, 'flaky');
});

test('finds two differences that only fail together', async (t) => {
  const dir = project(t, {
    committed: {
      'package.json': pkg(), '.gitignore': 'local.txt\n', '.github/workflows/ci.yml': ci('npm test'),
      'a.test.js': body("assert.ok(fs.existsSync('local.txt') || !process.env.CI);"),
    },
    local: { 'local.txt': 'x' },
  });
  const report = await check(dir);
  assert.equal(report.causes[0].kind, 'combination');
  assert.deepEqual(report.causes[0].changes.map((change) => change.id).sort(), ['env:CI', 'file:local.txt']);
});

test('reports two separate causes', async (t) => {
  const dir = project(t, {
    committed: {
      'package.json': pkg(), '.github/workflows/ci.yml': ci('npm test'),
      'a.test.js': body('assert.equal(new Date(0).getHours(), 7);'), 'b.test.js': body('assert.ok(!process.env.CI);'),
    },
  });
  const report = await check(dir, bangkok());
  assert.deepEqual(report.causes.map((cause) => cause.changes[0].id).sort(), ['env:CI', 'timezone']);
});

test('puts the cause that matches the CI log first and marks the other', async (t) => {
  const dir = project(t, {
    committed: {
      'package.json': pkg(), '.github/workflows/ci.yml': ci('npm test'),
      'a.test.js': body('assert.equal(new Date(0).getHours(), 7);').replace("'works'", "'local midnight'"),
      'b.test.js': body('assert.ok(!process.env.CI);').replace("'works'", "'not in ci'"),
    },
  });
  const log = '2026-12-01T10:00:00.0000000Z ✖ not in ci (1.2ms)\n2026-12-01T10:00:00.1000000Z ##[error]Process completed with exit code 1.\n';
  const report = await check(dir, { ...bangkok(), log });
  assert.deepEqual(report.causes.map((cause) => [cause.changes[0].id, cause.matchesCi]), [['env:CI', true], ['timezone', false]]);
});

test('detects uncommitted edits and missing local-only variables, without showing the value', async (t) => {
  const dir = project(t, {
    committed: {
      'package.json': pkg(), '.github/workflows/ci.yml': ci('npm test'), 'value.txt': 'old',
      'a.test.js': body("assert.equal(fs.readFileSync('value.txt', 'utf8'), 'new');"),
      'b.test.js': body('assert.ok(process.env.DEMO_KEY);'),
    },
    local: { 'value.txt': 'new' },
  });
  const options = await import('./helpers.mjs').then((helpers) => ({ env: { ...helpers.withoutCi(), DEMO_KEY: 'sk-very-secret' } }));
  const report = await check(dir, options);
  assert.deepEqual(report.causes.map((cause) => cause.changes[0].id).sort(), ['env:DEMO_KEY', 'file:value.txt']);
  assert.ok(!JSON.stringify(report).includes('sk-very-secret'));
});

test('runs the build CI runs, so ignored build output is not blamed', async (t) => {
  const dir = project(t, {
    committed: {
      'package.json': pkg({ scripts: { test: 'node --test', build: 'node build.js' } }), '.gitignore': 'dist\n',
      '.github/workflows/ci.yml': ci('npm test', '      - run: npm run build\n'),
      'build.js': "import fs from 'node:fs'; fs.mkdirSync('dist', { recursive: true }); fs.writeFileSync('dist/a.txt', 'ok');",
      'a.test.js': body("assert.equal(fs.readFileSync('dist/a.txt', 'utf8'), 'ok');"),
    },
    local: { 'dist/a.txt': 'ok' },
  });
  assert.equal((await check(dir)).verdict, 'not_reproduced');
});

test('workspace packages resolve to the copy, and node_modules survives', async (t) => {
  const dir = project(t, {
    committed: {
      'package.json': pkg({ workspaces: ['packages/*'], dependencies: { helper: '1.0.0' } }), '.gitignore': 'node_modules\n',
      '.github/workflows/ci.yml': ci('npm test'),
      'packages/core/package.json': JSON.stringify({ name: '@demo/core', version: '1.0.0', type: 'module', exports: './index.js' }),
      'packages/core/index.js': "export const where = import.meta.url; export const zone = new Date(0).getHours();\n",
      'a.test.js': `import assert from 'node:assert/strict';
import test from 'node:test';
import { where, zone } from '@demo/core';
import { value } from 'helper';
test('uses the copy', () => { assert.equal(value, 1); assert.ok(where.startsWith(new URL('.', import.meta.url).href)); assert.equal(zone, 7); });
`,
    },
    local: {
      'node_modules/helper/package.json': JSON.stringify({ name: 'helper', version: '1.0.0', type: 'module', exports: './index.js' }),
      'node_modules/helper/index.js': 'export const value = 1;\n',
    },
  });
  fs.mkdirSync(path.join(dir, 'node_modules/@demo'));
  fs.symlinkSync(path.join(dir, 'packages/core'), path.join(dir, 'node_modules/@demo/core'), 'junction');
  const before = fingerprint(dir);
  const report = await check(dir, { ...bangkok(), only: ['timezone'] });
  assert.equal(report.verdict, 'found', JSON.stringify(report.excerpt));
  assert.equal(fingerprint(dir), before);
  assert.ok(fs.existsSync(path.join(dir, 'node_modules/@demo/core/index.js')));
});

test('a hanging test counts as a failure and is stopped', async (t) => {
  const dir = project(t, {
    committed: {
      'package.json': pkg(), '.github/workflows/ci.yml': ci('npm test'),
      'a.test.js': "import test from 'node:test';\ntest('waits', async () => { if (process.env.CI) await new Promise((r) => setTimeout(r, 60000)); });\n",
    },
  });
  const report = await check(dir, { only: ['env'], timeoutMs: 6000 });
  assert.equal(report.causes[0].timedOut, true);
  assert.deepEqual(report.causes[0].changes.map((change) => change.id), ['env:CI']);
});

test('removes its temporary folders', async (t) => {
  const before = new Set(sandboxes());
  await check(project(t, EXAMPLES.env), { only: ['env'] });
  // Other test files run at the same time, so only look at folders that stay.
  await new Promise((resolve) => setTimeout(resolve, 200));
  const mine = sandboxes().filter((name) => !before.has(name));
  assert.ok(mine.length <= 1, `left behind: ${mine}`);
});

test('explains a test command that is not installed', async (t) => {
  const dir = project(t, { committed: { 'package.json': pkg(), '.github/workflows/ci.yml': ci('npm test') } });
  await assert.rejects(check(dir, { command: 'no-such-runner --all' }), /cannot start on this machine/);
});
