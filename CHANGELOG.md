# Changelog

## 0.1.0 — 2026-12-27

First release.

- Reads your GitHub Actions workflow and lists what is different on your machine: time zone, environment variables, file name case, untracked and uncommitted files, installed packages, runtime version, and test order.
- Applies one difference at a time in temporary copies and calls it a cause only when tests fail every time with it and pass every time without it (3 runs each by default).
- Narrows combinations with ddmin when no single difference is enough.
- `--run` and `--log` to match against a failed CI run, `--json` for machine-readable output.
- MCP server (`why-red mcp`) and an agent skill in `skills/why-red`.
