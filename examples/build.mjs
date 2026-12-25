// Builds small git repositories that pass on this machine and fail in CI, one per cause.
//   node examples/build.mjs [folder]        default: examples/out
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanEnv } from '../src/proc.mjs';

const workflow = (run, { setup = '', env = '', install = '' } = {}) => `name: CI
on: [push]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
${setup}${install}      - name: Run tests
        run: ${run}
${env}`;

const pkg = (extra = {}) => `${JSON.stringify({ name: 'demo', version: '1.0.0', private: true, type: 'module', scripts: { test: 'node --test' }, ...extra }, null, 2)}\n`;

const greet = (version, text) => ({
  'package.json': `${JSON.stringify({ name: 'greet', version, type: 'module', exports: './index.js' })}\n`,
  'index.js': `export const greet = (name) => ${text};\n`,
});

/** Each example: files to commit, then what this machine has on top of that. */
export const EXAMPLES = {
  timezone: {
    summary: 'An invoice date is formatted in the local time zone',
    committed: {
      'package.json': pkg(),
      '.github/workflows/ci.yml': workflow('npm test'),
      'src/invoice.js': `export const dueDate = (iso) => {
  const date = new Date(iso);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].join('-');
};
`,
      'test/invoice.test.js': `import assert from 'node:assert/strict';
import test from 'node:test';
import { dueDate } from '../src/invoice.js';

test('invoice is due on the first of the month', () => {
  assert.equal(dueDate('2026-01-31T18:30:00Z'), '2026-2-1');
});

test('keeps the year', () => {
  assert.match(dueDate('2026-06-15T12:00:00Z'), /^2026/);
});
`,
    },
  },
  env: {
    summary: 'One of several variables in the workflow changes the output',
    committed: {
      'package.json': pkg(),
      '.github/workflows/ci.yml': workflow('npm test', {
        env: "        env:\n          LOG_LEVEL: warn\n          PRICE_FORMAT: compact\n          REGION: us-east-1\n",
      }),
      'src/price.js': `export const price = (value) =>
  process.env.PRICE_FORMAT === 'compact' ? String(Math.round(value)) : value.toFixed(2);
`,
      'test/price.test.js': `import assert from 'node:assert/strict';
import test from 'node:test';
import { price } from '../src/price.js';

test('shows two decimals', () => assert.equal(price(9.5), '9.50'));
`,
    },
  },
  case: {
    summary: 'An import does not match the case of the file name',
    committed: {
      'package.json': pkg(),
      '.github/workflows/ci.yml': workflow('npm test'),
      'src/userCard.js': "export const userCard = (name) => `<b>${name}</b>`;\n",
      'test/card.test.js': `import assert from 'node:assert/strict';
import test from 'node:test';
import { userCard } from '../src/UserCard.js';

test('renders a name', () => assert.equal(userCard('Mali'), '<b>Mali</b>'));
`,
    },
  },
  checkout: {
    summary: 'A test reads a file that is ignored by git',
    committed: {
      'package.json': pkg(),
      '.gitignore': 'settings.local.json\nnotes.txt\n',
      '.github/workflows/ci.yml': workflow('npm test'),
      'test/settings.test.js': `import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('has a currency', () => {
  const settings = JSON.parse(fs.readFileSync(new URL('../settings.local.json', import.meta.url)));
  assert.equal(settings.currency, 'THB');
});
`,
    },
    local: { 'settings.local.json': '{ "currency": "THB" }\n', 'notes.txt': 'call the bank\n' },
  },
  install: {
    summary: 'node_modules is older than the lockfile',
    committed: {
      'package.json': pkg({ dependencies: { greet: 'file:vendor/greet-1.1.0.tgz' } }),
      '.gitignore': 'node_modules\n',
      '.github/workflows/ci.yml': workflow('npm test', { install: '      - run: npm ci\n' }),
      'test/greet.test.js': `import assert from 'node:assert/strict';
import test from 'node:test';
import { greet } from 'greet';

test('greets by name', () => assert.equal(greet('Mali'), 'Hello Mali'));
`,
    },
    prepare(dir, run) {
      for (const [version, text] of [['1.0.0', '`Hello ${name}`'], ['1.1.0', '`Hello, ${name}!`']]) {
        const source = fs.mkdtempSync(path.join(os.tmpdir(), 'greet-'));
        write(source, greet(version, text));
        fs.mkdirSync(path.join(dir, 'vendor'), { recursive: true });
        run(`npm pack --silent "${source}" --pack-destination vendor`);
        fs.rmSync(source, { recursive: true });
      }
      const manifest = path.join(dir, 'package.json');
      const current = fs.readFileSync(manifest, 'utf8');
      fs.writeFileSync(manifest, current.replace('1.1.0.tgz', '1.0.0.tgz'));
      run('npm install --silent --no-audit --no-fund --offline');
      fs.writeFileSync(manifest, current);
      run('npm install --silent --no-audit --no-fund --offline --package-lock-only');
    },
  },
  runtime: {
    summary: 'The code uses a function the Node.js version in CI does not have',
    committed: {
      'package.json': pkg(),
      '.github/workflows/ci.yml': workflow('npm test', {
        setup: '      - uses: actions/setup-node@v6\n        with:\n          node-version: 20\n',
      }),
      'test/tags.test.js': `import assert from 'node:assert/strict';
import test from 'node:test';

test('merges tags', () => {
  assert.deepEqual([...new Set(['a']).union(new Set(['b']))], ['a', 'b']);
});
`,
    },
  },
  order: {
    summary: 'A pytest test leaves a discount behind for the next one',
    committed: {
      '.github/workflows/ci.yml': workflow('python -m pytest -q'),
      'shop.py': `DISCOUNTS = {}


def total(price, code=None):
    return price - DISCOUNTS.get(code, 0) - DISCOUNTS.get("everyone", 0)
`,
      'test_shop.py': `import shop


def test_plain_price():
    assert shop.total(100) == 100


def test_unknown_code():
    assert shop.total(100, "nope") == 100


def test_member_discount():
    shop.DISCOUNTS["member"] = 10
    assert shop.total(100, "member") == 90


def test_sale_for_everyone():
    shop.DISCOUNTS["everyone"] = 20
    assert shop.total(100) == 80
`,
    },
  },
};

function write(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

export function commitAll(dir) {
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('add', '-A');
  git('-c', 'user.name=why-red', '-c', 'user.email=why-red@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'example');
}

/** Create a repository from { committed, prepare, local } and return its folder. */
export function buildExample(example, dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  write(dir, example.committed);
  example.prepare?.(dir, (command) => execSync(command, { cwd: dir, env: cleanEnv(), stdio: 'pipe' }));
  commitAll(dir);
  write(dir, example.local ?? {});
  return dir;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, 'out'));
  for (const [name, example] of Object.entries(EXAMPLES)) {
    console.log(`${path.relative(process.cwd(), buildExample(example, path.join(out, name)))}  ${example.summary}`);
  }
}
