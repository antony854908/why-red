import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { test } from 'node:test';
import { EXAMPLES } from '../examples/build.mjs';
import { project, withoutCi } from './helpers.mjs';

const CLI = path.join(import.meta.dirname, '..', 'src', 'cli.mjs');
const run = (cwd, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: withoutCi() });

test('text report, JSON report and exit code', (t) => {
  const dir = project(t, EXAMPLES.env);
  const text = run(dir, '--only', 'env', '--repeat', '2');
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /CAUSE: Environment variable PRICE_FORMAT/);
  assert.match(text.stdout, /PRICE_FORMAT.*compact.*npm test/);
  const json = JSON.parse(run(dir, '--only', 'env', '--repeat', '1', '--json', '--', 'node', '--test').stdout);
  assert.equal(json.command, 'node --test');
  assert.equal(json.causes[0].changes[0].id, 'env:PRICE_FORMAT');
  assert.equal(run(dir, '--only', 'timezone', '--repeat', '1').status, 1);
});

test('--list runs nothing', (t) => {
  const list = JSON.parse(run(project(t, EXAMPLES.case), '--list', '--json').stdout);
  assert.equal(list.workflow, 'ci.yml');
  assert.ok(list.differences.some((entry) => entry.id === 'env:CI'));
});

test('clear message and exit code 2 for wrong input', (t) => {
  const dir = project(t, EXAMPLES.env);
  for (const [args, message] of [[['--only', 'time'], /Unknown kind "time"/], [['--nope'], /--nope/], [['--repeat', '0'], /--repeat/], [['--log', 'x.txt'], /not found/], [['--run', 'https://example.com'], /Not a GitHub/]]) {
    const result = run(dir, ...args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr, /\n\s+at /);
  }
  assert.match(run(path.parse(dir).root, '--list').stderr, /not inside a git repository/);
});

test('MCP server: handshake, tools, progress and errors', async (t) => {
  const dir = project(t, EXAMPLES.env);
  const server = spawn(process.execPath, [CLI, 'mcp'], { env: withoutCi() });
  t.after(() => server.kill());
  const messages = [];
  const waiting = new Map();
  readline.createInterface({ input: server.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    messages.push(message);
    waiting.get(message.id)?.(message);
  });
  let next = 0;
  const ask = (method, params) => new Promise((resolve) => {
    const id = ++next;
    waiting.set(id, resolve);
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const hello = await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(hello.result.protocolVersion, '2025-06-18');
  server.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  assert.deepEqual((await ask('tools/list')).result.tools.map((tool) => tool.name), ['list_differences', 'inspect_ci', 'find_cause']);
  const found = await ask('tools/call', { name: 'find_cause', arguments: { directory: dir, only: ['env'] }, _meta: { progressToken: 'p' } });
  assert.equal(found.result.structuredContent.causes[0].changes[0].id, 'env:PRICE_FORMAT');
  assert.ok(messages.some((message) => message.method === 'notifications/progress'));
  const failed = await ask('tools/call', { name: 'list_differences', arguments: { directory: path.parse(dir).root } });
  assert.equal(failed.result.isError, true);
  assert.equal((await ask('nope')).error.code, -32601);
});
