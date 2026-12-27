import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { diagnose, KINDS, survey } from './diagnose.mjs';
import { fetchRun } from './github.mjs';
import { formatReport, formatSurvey, surveyToJson, toJson } from './report.mjs';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
/** Versions whose tools understand outputSchema and structuredContent. */
const STRUCTURED = new Set(['2025-11-25', '2025-06-18']);
const INFO = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const SKILL_URI = 'why-red://skill';
const REPORT_URI = 'why-red://report/latest';

const INSTRUCTIONS = `why-red finds why tests pass on this machine and fail in CI (GitHub Actions).

Call find_cause when a CI run is red and the same tests are green locally. Call list_differences for a quick look: it lists what differs from the workflow and runs no tests. Call inspect_ci to see the workflow why-red read: test command, runner, Node.js and Python versions, env vars, install and build steps.

How to read the verdict of find_cause:
- found: a tested difference makes the tests fail. The cause has what differs here vs CI, the counts with and without it, a reproduce command and a fix. Change the code (or the workflow, if the user asks for that), then call find_cause again with the same arguments: the fix holds when that cause is gone and the tests still pass here.
- possible: the tests depend on their order, and CI's order is unknown. Report it as a weak spot, not proof.
- not_reproduced: no tested difference matters. Read notes for what could not be tested (services, network, secrets, CPU, memory, system libraries). Do not invent a cause.
- fails_locally: the tests fail here with nothing changed. Debug that failure normally.
- flaky: the tests pass and fail here with nothing changed. Fix that first.

When you report a cause, quote the with and without counts and the reproduce command, and say so when proven is false or suspect is true.
Do not make CI match this machine by changing CI settings unless the user wants that; usually the code has the bug.
Pass run_url when you have the failed run URL, so causes are matched against the tests that failed there. The repository is only read: every run uses a temporary copy.`;

// Input fragments, shared by the tools.
const directory = { type: 'string', description: 'Absolute path of the project folder, inside a git repository.' };
const command = { type: 'string', description: 'Test command to use instead of the one from the workflow, for example "npx vitest run src/invoice.test.ts".' };
const run_url = { type: 'string', description: 'URL of a failed GitHub Actions run, to match causes against the tests that failed there. Needs GITHUB_TOKEN or a signed-in gh.' };
const log_file = { type: 'string', description: 'Absolute path of a saved CI log to match against, instead of run_url.' };
const workflow = { type: 'string', description: 'Use this workflow file when the repository has more than one that runs tests.' };
const job = { type: 'string', description: 'Use this job id from the workflow.' };
const only = { type: 'array', items: { type: 'string', enum: KINDS }, description: 'Only look at these kinds of difference.' };
const skip = { type: 'array', items: { type: 'string', enum: KINDS }, description: 'Leave out these kinds of difference.' };

const SURVEY_OUTPUT = {
  type: 'object',
  properties: {
    command: { type: ['string', 'null'] },
    workflow: { type: ['string', 'null'] },
    job: { type: ['string', 'null'] },
    runsOn: { type: 'string' },
    differences: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: KINDS },
          id: { type: 'string' },
          label: { type: 'string' },
          local: { type: 'string' },
          ci: { type: 'string' },
        },
        required: ['kind', 'id', 'label', 'local', 'ci'],
      },
    },
    notes: { type: 'array', items: { type: 'string' } },
  },
  required: ['command', 'workflow', 'job', 'runsOn', 'differences', 'notes'],
};

const CI_OUTPUT = {
  type: 'object',
  properties: {
    command: { type: ['string', 'null'] },
    workflow: { type: ['string', 'null'] },
    job: { type: ['string', 'null'] },
    step: { type: ['string', 'null'] },
    runsOn: { type: 'string' },
    directory: { type: 'string' },
    runtimes: {
      type: 'object',
      properties: {
        node: { type: 'array', items: { type: 'string' } },
        python: { type: 'array', items: { type: 'string' } },
      },
      required: ['node', 'python'],
    },
    env: { type: 'object', additionalProperties: { type: 'string' } },
    install: { type: 'array', items: { type: 'string' } },
    build: { type: 'array', items: { type: 'string' } },
    notes: { type: 'array', items: { type: 'string' } },
  },
  required: ['command', 'workflow', 'job', 'runsOn', 'directory', 'runtimes', 'env', 'install', 'build', 'notes'],
};

const CAUSE_OUTPUT = {
  type: 'object',
  properties: {
    kind: { type: 'string' },
    changes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          label: { type: 'string' },
          local: { type: 'string' },
          ci: { type: 'string' },
          fix: { type: 'string' },
        },
        required: ['label', 'local', 'ci'],
      },
    },
    with: { type: 'object', properties: { runs: { type: 'integer' }, failed: { type: 'integer' } }, required: ['runs', 'failed'] },
    without: { type: 'object', properties: { runs: { type: 'integer' }, passed: { type: 'integer' } }, required: ['runs', 'passed'] },
    proven: { type: 'boolean' },
    suspect: { type: 'boolean' },
    matchesCi: { type: ['boolean', 'null'] },
    reproduce: { type: 'string' },
    failures: { type: 'array', items: { type: 'string' } },
    excerpt: { type: 'array', items: { type: 'string' } },
  },
  required: ['kind', 'changes', 'with', 'without', 'reproduce'],
};

const REPORT_OUTPUT = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['found', 'possible', 'not_reproduced', 'fails_locally', 'flaky'] },
    command: { type: ['string', 'null'] },
    directory: { type: 'string' },
    workflow: { type: ['string', 'null'] },
    job: { type: ['string', 'null'] },
    runs: { type: 'integer' },
    causes: { type: 'array', items: CAUSE_OUTPUT },
    tried: {
      type: 'array',
      items: {
        type: 'object',
        properties: { kind: { type: 'string' }, result: { type: 'string' }, differences: { type: 'integer' }, reason: { type: 'string' } },
        required: ['kind', 'result'],
      },
    },
    notes: { type: 'array', items: { type: 'string' } },
    baseline: { type: 'object', properties: { runs: { type: 'integer' }, passed: { type: 'integer' } } },
    failures: { type: 'array', items: { type: 'string' } },
    excerpt: { type: 'array', items: { type: 'string' } },
  },
  required: ['verdict', 'command', 'causes', 'tried', 'notes', 'runs'],
};

const TOOLS = [
  {
    name: 'list_differences',
    title: 'List differences from CI',
    description: 'List how this machine differs from what the GitHub Actions workflow sets up for the tests: time zone, environment variables, file name case, files CI does not have, installed packages, runtime version, and test order. Runs no tests, so it is fast. Call it first to see the CI command and setup, or when the user only asks what differs.',
    inputSchema: {
      type: 'object',
      properties: { directory, command, only, workflow, job, run_url, log_file },
      required: ['directory'],
      additionalProperties: false,
    },
    outputSchema: SURVEY_OUTPUT,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'inspect_ci',
    title: 'Show the CI setup why-red reads',
    description: 'Show how why-red reads the GitHub Actions workflow: the test command it will run, the workflow file and job, runs-on, the Node.js and Python versions, env vars, and the install and build steps it repeats. Runs no tests, so it is fast. Use it when the question is about the CI setup, for example which Node.js version CI uses.',
    inputSchema: {
      type: 'object',
      properties: { directory, command, workflow, job, run_url, log_file },
      required: ['directory'],
      additionalProperties: false,
    },
    outputSchema: CI_OUTPUT,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'find_cause',
    title: 'Find why CI fails',
    description: 'Use when tests pass on this machine and fail in CI. Applies the differences from the workflow one at a time in temporary copies of the repository and runs the tests until they fail the way CI does. Returns the cause, the pass and fail counts with and without it, a command that reproduces it, and a suggested fix. Runs the test command several times (about 5 to 15), so it takes several times as long as the test suite. verdict: found = a difference makes the tests fail; possible = the tests depend on their order, a weak spot not proof; not_reproduced = no tested difference matters; fails_locally = it fails here with nothing changed; flaky = it passes and fails here with nothing changed.',
    inputSchema: {
      type: 'object',
      properties: {
        directory, command, run_url, log_file, only, skip, workflow, job,
        first: { type: 'boolean', description: 'Stop at the first proven cause.' },
        repeat: { type: 'integer', minimum: 1, maximum: 10, description: 'Runs with and without each cause (default 3).' },
        max_runs: { type: 'integer', minimum: 1, maximum: 200, description: 'Stop searching after this many test runs (default 60).' },
        timeout_seconds: { type: 'integer', minimum: 1, maximum: 86400, description: 'Limit for one test run, in seconds (default 600).' },
      },
      required: ['directory'],
      additionalProperties: false,
    },
    outputSchema: REPORT_OUTPUT,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
];

const PROMPTS = [
  {
    name: 'diagnose_ci_failure',
    title: 'Diagnose a CI failure',
    description: 'Use why-red to find why tests pass locally and fail in CI, then report the cause and the fix.',
    arguments: [
      { name: 'directory', description: 'Absolute path of the project folder', required: true },
      { name: 'run_url', description: 'URL of the failed GitHub Actions run, when you have it', required: false },
      { name: 'command', description: 'Test command, when it is not the workflow default', required: false },
    ],
  },
];

class InvalidParams extends Error {}

const invalid = (message) => {
  throw new InvalidParams(message);
};

/** Check the arguments against the tool's input schema, with messages a model can act on. */
function validate(tool, args) {
  const value = args ?? {};
  if (typeof value !== 'object' || Array.isArray(value)) invalid('arguments must be an object');
  const properties = tool.inputSchema.properties;
  for (const key of Object.keys(value)) {
    if (!(key in properties)) invalid(`Unknown argument "${key}" for ${tool.name}. Known: ${Object.keys(properties).join(', ')}`);
  }
  for (const key of tool.inputSchema.required ?? []) {
    if (value[key] === undefined) invalid(`Missing required argument "${key}"`);
  }
  if (typeof value.directory !== 'string' || !value.directory.trim()) invalid('directory must be a non-empty string');
  if (!path.isAbsolute(value.directory)) invalid(`directory must be an absolute path: ${value.directory}`);
  let isDirectory = false;
  try {
    isDirectory = fs.statSync(value.directory).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) invalid(`directory not found: ${value.directory}`);
  for (const key of ['command', 'run_url', 'log_file', 'workflow', 'job']) {
    if (value[key] !== undefined && (typeof value[key] !== 'string' || !value[key].trim())) invalid(`${key} must be a non-empty string`);
  }
  for (const key of ['only', 'skip']) {
    if (value[key] === undefined) continue;
    if (!Array.isArray(value[key])) invalid(`${key} must be an array of kinds: ${KINDS.join(', ')}`);
    const unknown = value[key].find((kind) => !KINDS.includes(kind));
    if (unknown !== undefined) invalid(`Unknown kind "${unknown}". Use: ${KINDS.join(', ')}`);
  }
  if (value.first !== undefined && typeof value.first !== 'boolean') invalid('first must be true or false');
  for (const [key, max] of [['repeat', 10], ['max_runs', 200], ['timeout_seconds', 86400]]) {
    if (value[key] === undefined) continue;
    if (!Number.isInteger(value[key]) || value[key] < 1 || value[key] > max) invalid(`${key} must be a whole number from 1 to ${max}`);
  }
  if (value.log_file !== undefined && !fs.existsSync(value.log_file)) invalid(`Log file not found: ${value.log_file}`);
  return value;
}

function formatCi({ ci, notes }) {
  const lines = [`${ci.command ?? '(no test command)'}${ci.file ? `  (${ci.file}, job ${ci.job})` : ''}`];
  lines.push(`  runs on: ${ci.runsOn}`, `  directory: ${ci.directory}`);
  if (ci.runtimes.node.length) lines.push(`  node: ${ci.runtimes.node.join(', ')}`);
  if (ci.runtimes.python.length) lines.push(`  python: ${ci.runtimes.python.join(', ')}`);
  const env = Object.entries(ci.env);
  if (env.length) lines.push(`  env: ${env.map(([key, value]) => `${key}=${value}`).join(', ')}`);
  for (const line of ci.install) lines.push(`  install: ${line}`);
  for (const line of ci.build) lines.push(`  build: ${line}`);
  if (notes.length) lines.push('', 'Notes:', ...notes.map((note) => `  - ${note}`));
  return lines.join('\n');
}

function ciToJson({ ci, notes }) {
  return {
    command: ci.command,
    workflow: ci.file,
    job: ci.job,
    step: ci.step ?? null,
    runsOn: ci.runsOn,
    directory: ci.directory,
    runtimes: ci.runtimes,
    env: ci.env,
    install: ci.install,
    build: ci.build,
    notes,
  };
}

async function optionsFrom(args) {
  return {
    cwd: args.directory,
    command: args.command,
    only: args.only,
    skip: args.skip,
    workflow: args.workflow,
    job: args.job,
    run: args.run_url ? await fetchRun(args.run_url) : undefined,
    log: args.log_file ? fs.readFileSync(args.log_file, 'utf8') : undefined,
  };
}

/** Runs one tool and returns the JSON data for structuredContent and the text a model reads. */
async function runTool(name, args, { signal, onProgress }) {
  const options = await optionsFrom(args);
  if (name === 'inspect_ci' || name === 'list_differences') {
    const found = survey(options);
    if (name === 'inspect_ci') return { data: ciToJson(found), text: formatCi(found) };
    return { data: surveyToJson(found), text: formatSurvey(found) };
  }
  const report = await diagnose({
    ...options,
    first: args.first,
    repeat: args.repeat,
    maxRuns: args.max_runs,
    timeoutMs: args.timeout_seconds ? args.timeout_seconds * 1000 : undefined,
    signal,
  }, onProgress);
  return { data: toJson(report), text: formatReport(report) };
}

function promptText(args) {
  const lines = [
    `The tests in ${args.directory} pass on this machine but fail in CI.`,
    '',
    'Find out why with the why-red server, then report the cause:',
    `1. Call list_differences for ${args.directory}. Check the test command it reports; if that is not the command that fails in CI, say so.`,
  ];
  const causeArgs = [`directory: ${args.directory}`];
  if (args.run_url) causeArgs.push(`run_url: ${args.run_url}`);
  if (args.command) causeArgs.push(`command: ${args.command}`);
  lines.push(`2. Call find_cause with ${causeArgs.join(', ')}.`);
  lines.push(
    '3. Act on the verdict:',
    '   - found: explain in one paragraph what differs here vs CI, quote the with and without counts and the reproduce command, and give the fix. Apply the fix only if the user asked for it, then call find_cause again the same way: the fix holds when that cause is gone.',
    '   - possible: the tests depend on their order, and CI\'s order is unknown. Report it as a weak spot, not proof.',
    '   - not_reproduced: no tested difference explains it. Quote the notes on what was not tested, and do not invent a cause.',
    '   - fails_locally or flaky: say so and deal with that first.',
    'Do not make CI match this machine by changing CI settings unless the user wants that. Do not claim a cause when proven is false or suspect is true.',
  );
  return lines.join('\n');
}

/** MCP server: newline-delimited JSON-RPC on stdin and stdout. */
export function serve(input = process.stdin, output = process.stdout) {
  const send = (message) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  let protocol = VERSIONS[0];
  let lastReport = null;
  const inflight = new Map();
  const structured = () => STRUCTURED.has(protocol);

  const tools = () => TOOLS.map((tool) => {
    if (structured()) return tool;
    const { outputSchema, ...rest } = tool;
    return rest;
  });

  const resources = () => {
    const list = [{
      uri: SKILL_URI,
      name: 'why-red agent skill',
      title: 'Agent skill',
      description: 'How an AI agent should use why-red: the steps, what each verdict means, and the rules for reporting a cause.',
      mimeType: 'text/markdown',
    }];
    if (lastReport) {
      list.push({
        uri: REPORT_URI,
        name: 'latest diagnosis report',
        title: 'Latest diagnosis report',
        description: 'The JSON report from the last find_cause call in this session.',
        mimeType: 'application/json',
      });
    }
    return list;
  };

  const callTool = async (id, params) => {
    const tool = TOOLS.find((entry) => entry.name === params.name);
    if (!tool) {
      send({ id, error: { code: -32602, message: `Unknown tool: ${params.name}. Known: ${TOOLS.map((entry) => entry.name).join(', ')}` } });
      return;
    }
    let args;
    try {
      args = validate(tool, params.arguments);
    } catch (error) {
      if (error instanceof InvalidParams) {
        send({ id, error: { code: -32602, message: error.message } });
        return;
      }
      throw error;
    }
    const controller = new AbortController();
    inflight.set(id, controller);
    const progressToken = params._meta?.progressToken;
    let progress = 0;
    const onProgress = (message) => {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (progressToken !== undefined) send({ method: 'notifications/progress', params: { progressToken, progress: ++progress, message } });
    };
    try {
      const { data, text } = await runTool(tool.name, args, { signal: controller.signal, onProgress });
      if (controller.signal.aborted) return;
      const result = { content: [{ type: 'text', text }] };
      if (structured()) result.structuredContent = data;
      if (tool.name === 'find_cause') {
        const first = lastReport === null;
        lastReport = JSON.stringify(data, null, 2);
        if (first) send({ method: 'notifications/resources/list_changed' });
      }
      send({ id, result });
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError') return;
      send({ id, result: { content: [{ type: 'text', text: String(error?.message ?? error) }], isError: true } });
    } finally {
      inflight.delete(id);
    }
  };

  const handle = async (message) => {
    const { id, method, params = {} } = message;
    if (method === 'notifications/cancelled') {
      const controller = inflight.get(params.requestId);
      if (controller) controller.abort();
      return;
    }
    if (id === undefined) return;
    if (method === 'initialize') {
      protocol = VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0];
      send({
        id,
        result: {
          protocolVersion: protocol,
          capabilities: { tools: { listChanged: false }, resources: { listChanged: true }, prompts: { listChanged: false } },
          serverInfo: { name: 'why-red', title: 'why-red', version: INFO.version },
          instructions: INSTRUCTIONS,
        },
      });
    } else if (method === 'ping') {
      send({ id, result: {} });
    } else if (method === 'tools/list') {
      send({ id, result: { tools: tools() } });
    } else if (method === 'tools/call') {
      await callTool(id, params);
    } else if (method === 'resources/list') {
      send({ id, result: { resources: resources() } });
    } else if (method === 'resources/read') {
      if (params.uri === SKILL_URI) {
        send({ id, result: { contents: [{ uri: SKILL_URI, mimeType: 'text/markdown', text: fs.readFileSync(new URL('../skills/why-red/SKILL.md', import.meta.url), 'utf8') }] } });
      } else if (params.uri === REPORT_URI && lastReport) {
        send({ id, result: { contents: [{ uri: REPORT_URI, mimeType: 'application/json', text: lastReport }] } });
      } else {
        send({ id, error: { code: -32002, message: `Resource not found: ${params.uri}` } });
      }
    } else if (method === 'prompts/list') {
      send({ id, result: { prompts: PROMPTS } });
    } else if (method === 'prompts/get') {
      const prompt = PROMPTS.find((entry) => entry.name === params.name);
      if (!prompt) {
        send({ id, error: { code: -32602, message: `Unknown prompt: ${params.name}` } });
        return;
      }
      const args = params.arguments ?? {};
      if (typeof args.directory !== 'string' || !args.directory.trim()) {
        send({ id, error: { code: -32602, message: 'Missing required argument: directory' } });
        return;
      }
      send({ id, result: { description: prompt.description, messages: [{ role: 'user', content: { type: 'text', text: promptText(args) } }] } });
    } else {
      send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  };

  readline.createInterface({ input }).on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      send({ id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    handle(message).catch((error) => {
      if (message.id !== undefined) send({ id: message.id, error: { code: -32603, message: String(error?.message ?? error) } });
    });
  });
}
