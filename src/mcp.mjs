import fs from 'node:fs';
import readline from 'node:readline';
import { diagnose, KINDS, survey } from './diagnose.mjs';
import { fetchRun } from './github.mjs';
import { surveyToJson, toJson } from './report.mjs';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const shared = {
  directory: { type: 'string', description: 'Absolute path of the project folder, inside a git repository' },
  command: { type: 'string', description: 'Test command. Default: the test step of the GitHub Actions workflow' },
  run_url: { type: 'string', description: 'URL of the failed GitHub Actions run, to match the failing tests' },
  log_file: { type: 'string', description: 'Absolute path of a saved CI log, instead of run_url' },
  only: { type: 'array', items: { type: 'string', enum: KINDS }, description: 'Limit to these kinds of difference' },
};

const TOOLS = [
  {
    name: 'list_differences',
    title: 'List differences from CI',
    description: 'List how this machine differs from the CI job that runs the tests: time zone, environment variables, file name case, uncommitted files, installed packages, runtime version. Fast, runs no tests.',
    inputSchema: { type: 'object', properties: shared, required: ['directory'], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'find_cause',
    title: 'Find why CI fails',
    description: 'Use when tests pass locally and fail in CI. Applies the differences one at a time in temporary copies of the repository and runs the tests, until they fail the way CI does. Returns the cause, pass and fail counts with and without it, and a command that reproduces it. Runs the test command several times, so it takes several times as long as the test suite. Verdicts: found, possible (a weak spot, not proof), not_reproduced, fails_locally, flaky.',
    inputSchema: {
      type: 'object',
      properties: {
        ...shared,
        first: { type: 'boolean', description: 'Stop at the first proven cause' },
        timeout_seconds: { type: 'integer', minimum: 1, description: 'Limit for one test run (default 600)' },
      },
      required: ['directory'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
];

async function call(name, args, onProgress) {
  if (typeof args.directory !== 'string') throw new Error('directory is required');
  const options = {
    cwd: args.directory,
    command: args.command,
    only: args.only,
    first: args.first,
    timeoutMs: args.timeout_seconds && args.timeout_seconds * 1000,
    run: args.run_url ? await fetchRun(args.run_url) : undefined,
    log: args.log_file ? fs.readFileSync(args.log_file, 'utf8') : undefined,
  };
  if (name === 'list_differences') return surveyToJson(survey(options));
  return toJson(await diagnose(options, onProgress));
}

/** Minimal MCP server: newline-delimited JSON-RPC on stdin and stdout. */
export function serve(input = process.stdin, output = process.stdout) {
  const send = (message) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

  const handle = async ({ id, method, params = {} }) => {
    if (id === undefined) return; // notifications need no answer
    if (method === 'initialize') {
      send({
        id,
        result: {
          protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'why-red', version },
        },
      });
    } else if (method === 'ping') {
      send({ id, result: {} });
    } else if (method === 'tools/list') {
      send({ id, result: { tools: TOOLS } });
    } else if (method === 'tools/call') {
      if (!TOOLS.some((tool) => tool.name === params.name)) {
        send({ id, error: { code: -32602, message: `Unknown tool: ${params.name}` } });
        return;
      }
      const progressToken = params._meta?.progressToken;
      let progress = 0;
      const onProgress = (message) => {
        if (progressToken !== undefined) {
          send({ method: 'notifications/progress', params: { progressToken, progress: ++progress, message } });
        }
      };
      try {
        const result = await call(params.name, params.arguments ?? {}, onProgress);
        send({ id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] } });
      } catch (error) {
        send({ id, result: { content: [{ type: 'text', text: String(error.message ?? error) }], isError: true } });
      }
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
    handle(message);
  });
}
