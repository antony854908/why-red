#!/usr/bin/env node
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { diagnose, KINDS, survey } from './diagnose.mjs';
import { fetchRun } from './github.mjs';
import { UsageError } from './repo.mjs';
import { formatReport, formatSurvey, palette, surveyToJson, toJson } from './report.mjs';

const HELP = `why-red: tests pass here and fail in CI. Find out why.

Usage
  why-red [options] [-- <test command>]
  why-red mcp                 Start the MCP server on stdio

With no command, the test step of your GitHub Actions workflow is used.

Options
  --run <url>       Failed GitHub Actions run to match against (needs GITHUB_TOKEN or gh)
  --log <file>      Saved CI log to match against
  --list            Only list the differences, run nothing
  --only <kinds>    Test only these: ${KINDS.join(', ')}
  --skip <kinds>    Leave these out
  --first           Stop at the first proven cause
  --repeat <n>      Runs with and without each cause (default 3)
  --max-runs <n>    Stop searching after this many runs (default 60)
  --timeout <s>     Limit for one test run in seconds (default 600)
  --workflow <file> --job <id>   Choose the test step
  --json            Machine-readable result
  -h, --help        -v, --version

Exit codes
  0  cause found        1  not reproduced, or only a possible cause
  2  could not run      3  fails or is flaky on this machine as well`;

const EXIT = { found: 0, possible: 1, not_reproduced: 1, fails_locally: 3, flaky: 3 };

function kinds(value) {
  const list = (value ?? '').split(',').map((kind) => kind.trim()).filter(Boolean);
  const unknown = list.find((kind) => !KINDS.includes(kind));
  if (unknown) throw new UsageError(`Unknown kind "${unknown}". Use: ${KINDS.join(', ')}`);
  return list;
}

function count(value, name) {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new UsageError(`${name} needs a whole number above 0.`);
  return number;
}

/** Put quotes back around arguments the shell already split. */
const join = (words) => words.map((word) => (/^[^\s"'|&;<>()$`*?]+$/.test(word) ? word : `"${word.replaceAll('"', '\\"')}"`)).join(' ');

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === 'mcp') {
    const { serve } = await import('./mcp.mjs');
    return serve();
  }
  const split = argv.indexOf('--');
  const command = split === -1 ? '' : argv.length === split + 2 ? argv[split + 1] : join(argv.slice(split + 1));
  let values;
  try {
    ({ values } = parseArgs({
      args: split === -1 ? argv : argv.slice(0, split),
      options: {
        run: { type: 'string' }, log: { type: 'string' }, list: { type: 'boolean' },
        only: { type: 'string' }, skip: { type: 'string' }, first: { type: 'boolean' },
        repeat: { type: 'string' }, 'max-runs': { type: 'string' }, timeout: { type: 'string' },
        workflow: { type: 'string' }, job: { type: 'string' }, json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
      },
    }));
  } catch (error) {
    throw new UsageError(error.message);
  }
  if (values.help) return console.log(HELP);
  if (values.version) {
    return console.log(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  }
  if (values.log && !fs.existsSync(values.log)) throw new UsageError(`Log file not found: ${values.log}`);

  const seconds = count(values.timeout, '--timeout');
  const options = {
    command,
    run: values.run ? await fetchRun(values.run) : undefined,
    log: values.log ? fs.readFileSync(values.log, 'utf8') : undefined,
    only: kinds(values.only),
    skip: kinds(values.skip),
    first: values.first,
    repeat: count(values.repeat, '--repeat'),
    maxRuns: count(values['max-runs'], '--max-runs'),
    timeoutMs: seconds && seconds * 1000,
    workflow: values.workflow,
    job: values.job,
  };

  if (values.list) {
    const found = survey(options);
    return console.log(values.json ? JSON.stringify(surveyToJson(found), null, 2) : formatSurvey(found));
  }
  const colors = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  const dim = palette(Boolean(process.stderr.isTTY) && !process.env.NO_COLOR).dim;
  const report = await diagnose(options, (message) => process.stderr.write(`${dim(`· ${message}`)}\n`));
  process.stderr.write('\n');
  console.log(values.json ? JSON.stringify(toJson(report), null, 2) : formatReport(report, { colors }));
  process.exitCode = EXIT[report.verdict];
}

main().catch((error) => {
  console.error(error instanceof UsageError ? `why-red: ${error.message}` : error);
  process.exitCode = 2;
});
