<h1 align="center">why-red</h1>

<p align="center"><b>Tests pass on your machine and fail in CI. Find out why without pushing guesses.</b></p>

<p align="center">
  <a href="https://www.npmjs.com/package/why-red"><img src="https://img.shields.io/npm/v/why-red?color=cb3837&label=npm" alt="npm version"></a>
  <a href="https://github.com/antony854908/why-red/actions/workflows/ci.yml"><img src="https://github.com/antony854908/why-red/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/npm/l/why-red?color=blue" alt="MIT license"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/node/v/why-red" alt="Node.js version"></a>
</p>

<p align="center"><img src="docs/demo.svg" width="760" alt="why-red runs npm test in temporary copies and reports the time zone as the cause: passes 3 of 3 like here, fails 3 of 3 like CI, with a command to reproduce it"></p>

<p align="center"><a href="#quick-start">Quick start</a> · <a href="#what-it-tests">What it tests</a> · <a href="#use-it-with-an-ai-agent">AI agents</a> · <a href="#limits">Limits</a> · <a href="README.th.md">ภาษาไทย</a></p>

why-red reads your GitHub Actions workflow and lists what is different on your machine. Then it applies those differences one at a time, in temporary copies of your repository, and runs your tests until they fail the way CI does.

You get the cause, how often the tests fail with and without it, and a command that shows the failure on your machine.

## Quick start

You need Node.js 20.11 or newer and Git. Run this in your project:

```sh
npx why-red
```

It uses the test command from your workflow. To choose another one:

```sh
npx why-red -- npx vitest run src/invoice.test.ts
```

To check the result against the run that failed (needs `GITHUB_TOKEN` or a signed-in `gh`):

```sh
npx why-red --run https://github.com/you/app/actions/runs/123456789
```

To see the differences without running anything:

```sh
npx why-red --list
```

## What it tests

| Difference | How it is tested |
| --- | --- |
| **Time zone** | Runs in UTC, or in the zone your workflow sets |
| **Environment variables** | Sets `CI` and the workflow's `env`, and removes variables only you have. Finds the one that matters |
| **File name case** | Makes `./Button` fail when git has `button.js`, as it does on Linux |
| **Files CI does not have** | Removes untracked and ignored files, and undoes uncommitted edits. Finds the one that matters |
| **Installed packages** | Installs from scratch with the command CI uses |
| **Runtime version** | Runs with the Node.js or Python version from your workflow |
| **Test order** | Shuffles the tests. For pytest it also names the test that breaks the other one |

If no single difference is enough, it tries all of them together and narrows that down to the smallest combination that fails.

A cause is only called a cause when the tests fail every time with it and pass every time without it (3 runs each by default). Test order is reported as *possible*, because the order CI used is not known.

## Use it with an AI agent

**Skill.** Copy [`skills/why-red`](skills/why-red) into your agent's skills folder, for example `~/.claude/skills/` for Claude Code.

**MCP server.** Add this to your client's MCP configuration:

```json
{
  "mcpServers": {
    "why-red": { "command": "npx", "args": ["-y", "why-red", "mcp"] }
  }
}
```

It tells the model how to read a verdict, and has:

- **Tools:** `list_differences` (fast, runs no tests), `inspect_ci` (the command, runner, versions, env and steps why-red reads from the workflow) and `find_cause` (runs the tests and returns the cause, counts, reproduce command and fix as JSON).
- **Resources:** `why-red://skill` (the agent skill) and `why-red://report/latest` (the last diagnosis report of the session).
- **Prompt:** `diagnose_ci_failure`, a ready-made request that walks the model through the tools.
- Progress updates while the tests run, and cancellation when the client aborts.

## Try the examples

Seven small repositories, one for each difference. They pass on your machine and fail in CI.

```sh
npm install
npm run examples
cd examples/out/env
node ../../../src/cli.mjs
```

The time zone example needs a machine in UTC+7. The case example needs Windows or macOS.

## Limits

- **CI:** GitHub Actions only. For other systems, pass the test command, and standard GitHub settings are assumed.
- **Not compared:** services such as databases, network, secrets, CPU and memory limits, and system libraries. When nothing explains the failure, why-red says so.
- **Test order:** Vitest, Jest, pytest, and `node --test` on Node.js 24 or newer.
- **Python versions:** need [uv](https://docs.astral.sh/uv/) and a `pip install` or `uv` step in the workflow.
- **pnpm and Yarn:** a clean install uses your workflow's command, but these two have not been tested yet.
- **Time:** your test suite runs about 5 to 15 times. For a slow suite, pass a command that runs only the failing file.

## What it does to your machine

- Your repository is only read. Every run uses a new copy in the system's temporary folder, and the copy is deleted afterwards.
- Installed packages are linked into the copy, not duplicated. A test that writes into a package's own folder would write to the real one.
- It runs your project's test, install and build commands, so only use it on code you trust. Other workflow steps are listed, never run.
- Node.js versions come from nodejs.org, are checked against their published SHA-256, and stay in `~/.cache/why-red`.
- Values of variables that only exist on your machine are never printed by why-red. Your tests' own output is shown as it is.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Cause found |
| 1 | Not reproduced, or only a possible cause |
| 2 | Could not run |
| 3 | Fails, or is flaky, on this machine as well |

Run `npx why-red --help` for all options. `--json` gives the full result.

## License

[MIT](LICENSE)
