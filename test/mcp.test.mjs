import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { test } from 'node:test';
import { EXAMPLES } from '../examples/build.mjs';
import { project, withoutCi } from './helpers.mjs';

const CLI = path.join(import.meta.dirname, '..', 'src', 'cli.mjs');

/** Start the server and talk newline-delimited JSON-RPC to it. */
function connect(t) {
  const server = spawn(process.execPath, [CLI, 'mcp'], { env: withoutCi() });
  t.after(() => server.kill());
  const messages = [];
  const waiting = new Map();
  readline.createInterface({ input: server.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    messages.push(message);
    if (message.id !== undefined) waiting.get(message.id)?.(message);
  });
  let next = 0;
  const send = (method, params) => {
    const id = ++next;
    const promise = new Promise((resolve) => waiting.set(id, resolve));
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return { id, promise };
  };
  const ask = async (method, params) => (await send(method, params)).promise;
  const notify = (method, params) => server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  const initialize = (protocolVersion = '2025-06-18') =>
    ask('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  return { server, messages, ask, send, notify, initialize };
}

test('MCP: instructions, capabilities and tool schemas', async (t) => {
  const { ask, initialize, notify } = connect(t);
  const hello = await initialize('2025-06-18');
  assert.equal(hello.result.protocolVersion, '2025-06-18');
  assert.equal(hello.result.serverInfo.name, 'why-red');
  assert.match(hello.result.instructions, /find_cause/);
  assert.match(hello.result.instructions, /Do not invent a cause/);
  assert.ok(hello.result.capabilities.tools);
  assert.ok(hello.result.capabilities.resources);
  assert.ok(hello.result.capabilities.prompts);
  notify('notifications/initialized', {});
  const { tools } = (await ask('tools/list', {})).result;
  assert.deepEqual(tools.map((tool) => tool.name), ['list_differences', 'inspect_ci', 'find_cause']);
  for (const tool of tools) assert.equal(tool.outputSchema.type, 'object');
  const find = tools.find((tool) => tool.name === 'find_cause');
  assert.ok(find.inputSchema.properties.repeat && find.inputSchema.properties.max_runs && find.inputSchema.properties.skip);
  assert.ok(tools.every((tool) => tool.annotations && typeof tool.description === 'string' && tool.description.length > 40));
});

test('MCP: older clients get no outputSchema and no structuredContent', async (t) => {
  const { ask, initialize } = connect(t);
  const hello = await initialize('2024-11-05');
  assert.equal(hello.result.protocolVersion, '2024-11-05');
  const { tools } = (await ask('tools/list', {})).result;
  assert.ok(tools.every((tool) => tool.outputSchema === undefined));
  const dir = project(t, EXAMPLES.env);
  const list = await ask('tools/call', { name: 'list_differences', arguments: { directory: dir } });
  assert.equal(list.result.structuredContent, undefined);
  assert.match(list.result.content[0].text, /PRICE_FORMAT/);
});

test('MCP: list_differences and inspect_ci', async (t) => {
  const { ask, initialize } = connect(t);
  await initialize('2025-06-18');
  const dir = project(t, EXAMPLES.env);
  const list = await ask('tools/call', { name: 'list_differences', arguments: { directory: dir } });
  const survey = list.result.structuredContent;
  assert.equal(survey.command, 'npm test');
  assert.ok(survey.differences.some((entry) => entry.id === 'env:PRICE_FORMAT'));
  assert.match(list.result.content[0].text, /PRICE_FORMAT/);
  assert.ok(!list.result.isError);
  const ci = await ask('tools/call', { name: 'inspect_ci', arguments: { directory: dir } });
  const setup = ci.result.structuredContent;
  assert.equal(setup.command, 'npm test');
  assert.equal(setup.workflow, 'ci.yml');
  assert.equal(typeof setup.runsOn, 'string');
  assert.ok(Array.isArray(setup.runtimes.node) && Array.isArray(setup.runtimes.python));
  assert.ok(Array.isArray(setup.install) && Array.isArray(setup.notes));
  assert.match(ci.result.content[0].text, /runs on: /);
});

test('MCP: find_cause, progress, resources and the latest report', async (t) => {
  const { ask, initialize, notify, messages } = connect(t);
  await initialize('2025-11-25');
  notify('notifications/initialized', {});
  const dir = project(t, EXAMPLES.env);
  const before = await ask('resources/list', {});
  assert.deepEqual(before.result.resources.map((resource) => resource.uri), ['why-red://skill']);
  const skill = await ask('resources/read', { uri: 'why-red://skill' });
  assert.match(skill.result.contents[0].text, /name: why-red/);
  const found = await ask('tools/call', { name: 'find_cause', arguments: { directory: dir, only: ['env'], repeat: 2 }, _meta: { progressToken: 'p' } });
  assert.equal(found.result.structuredContent.verdict, 'found');
  assert.equal(found.result.structuredContent.causes[0].changes[0].id, 'env:PRICE_FORMAT');
  assert.equal(typeof found.result.structuredContent.causes[0].reproduce, 'string');
  assert.match(found.result.content[0].text, /CAUSE: Environment variable PRICE_FORMAT/);
  assert.match(found.result.content[0].text, /Reproduce:/);
  assert.ok(messages.some((message) => message.method === 'notifications/progress'));
  assert.ok(messages.some((message) => message.method === 'notifications/resources/list_changed'));
  const after = await ask('resources/list', {});
  assert.ok(after.result.resources.some((resource) => resource.uri === 'why-red://report/latest'));
  const report = await ask('resources/read', { uri: 'why-red://report/latest' });
  assert.equal(JSON.parse(report.result.contents[0].text).verdict, 'found');
  const missing = await ask('resources/read', { uri: 'why-red://nope' });
  assert.equal(missing.error.code, -32002);
});

test('MCP: prompts', async (t) => {
  const { ask, initialize } = connect(t);
  await initialize('2025-06-18');
  const list = await ask('prompts/list', {});
  assert.deepEqual(list.result.prompts.map((prompt) => prompt.name), ['diagnose_ci_failure']);
  const got = await ask('prompts/get', {
    name: 'diagnose_ci_failure',
    arguments: { directory: '/home/me/app', run_url: 'https://github.com/o/r/actions/runs/1' },
  });
  const text = got.result.messages[0].content.text;
  assert.match(text, /\/home\/me\/app/);
  assert.match(text, /run_url: https:\/\/github.com\/o\/r\/actions\/runs\/1/);
  assert.match(text, /find_cause/);
  assert.equal((await ask('prompts/get', { name: 'diagnose_ci_failure', arguments: {} })).error.code, -32602);
  assert.equal((await ask('prompts/get', { name: 'nope', arguments: { directory: '/x' } })).error.code, -32602);
});

test('MCP: bad arguments are refused with -32602, usage errors are tool errors', async (t) => {
  const { ask, initialize } = connect(t);
  await initialize('2025-06-18');
  const dir = project(t, EXAMPLES.env);
  const cases = [
    ['list_differences', { directory: 'relative/path' }, /absolute/],
    ['list_differences', { directory: path.join(dir, 'nope') }, /not found/],
    ['list_differences', { directory: dir, only: ['time'] }, /Unknown kind/],
    ['list_differences', { directory: dir, bogus: true }, /Unknown argument/],
    ['list_differences', {}, /Missing required argument/],
    ['find_cause', { directory: dir, repeat: 0 }, /repeat/],
    ['find_cause', { directory: dir, log_file: path.join(dir, 'missing.log') }, /Log file not found/],
  ];
  for (const [name, args, pattern] of cases) {
    const response = await ask('tools/call', { name, arguments: args });
    assert.equal(response.error?.code, -32602, `${name} ${JSON.stringify(args)}`);
    assert.match(response.error.message, pattern);
  }
  const unknown = await ask('tools/call', { name: 'nope', arguments: {} });
  assert.equal(unknown.error.code, -32602);
  const outside = await ask('tools/call', { name: 'list_differences', arguments: { directory: path.parse(dir).root } });
  assert.equal(outside.result.isError, true);
  assert.match(outside.result.content[0].text, /not inside a git repository/);
  assert.equal((await ask('nope', {})).error.code, -32601);
});

test('MCP: a cancelled call stops and the server keeps answering', async (t) => {
  const { ask, send, initialize, notify, messages, server } = connect(t);
  await initialize('2025-06-18');
  const dir = project(t, EXAMPLES.env);
  const hang = 'node -e "setTimeout(()=>{}, 60000)"';
  const { id } = send('tools/call', { name: 'find_cause', arguments: { directory: dir, command: hang, timeout_seconds: 120 } });
  await new Promise((resolve) => setTimeout(resolve, 900));
  notify('notifications/cancelled', { requestId: id, reason: 'user cancelled' });
  const ping = await ask('ping', {});
  assert.deepEqual(ping.result, {});
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(messages.some((message) => message.id === id), false);
  assert.equal(server.exitCode, null);
  const list = await ask('tools/call', { name: 'list_differences', arguments: { directory: dir } });
  assert.equal(list.result.structuredContent.command, 'npm test');
});
