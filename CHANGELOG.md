# Changelog

## 0.2.1 — 2026-12-27

- A step that installs a test runner (`python -m pip install pytest`) is no longer taken for the test step. why-red now reads its own CI as `npm test`.

## 0.2.0 — 2026-12-27

MCP server built for AI agents.

- Server instructions: initialize now tells the model how to read each verdict and what not to claim.
- Tools: `list_differences`, new `inspect_ci` (test command, runner, versions, env, install and build steps) and `find_cause` (now also takes `skip`, `repeat`, `max_runs`, `workflow` and `job`).
- Structured output: output schemas and `structuredContent` JSON on protocol 2025-06-18 and later, and a readable text summary for every client.
- Resources: `why-red://skill` and `why-red://report/latest` (the last diagnosis report of the session).
- A prompt: `diagnose_ci_failure`.
- Argument validation with messages a model can act on, and cancellation: `notifications/cancelled` kills the running test and the server keeps answering.

## 0.1.0 — 2026-12-27

First release.

- Reads your GitHub Actions workflow and lists what is different on your machine: time zone, environment variables, file name case, untracked and uncommitted files, installed packages, runtime version, and test order.
- Applies one difference at a time in temporary copies and calls it a cause only when tests fail every time with it and pass every time without it (3 runs each by default).
- Narrows combinations with ddmin when no single difference is enough.
- `--run` and `--log` to match against a failed CI run, `--json` for machine-readable output.
- MCP server (`why-red mcp`) and an agent skill in `skills/why-red`.
