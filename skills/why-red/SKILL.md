---
name: why-red
description: Find out why tests pass locally and fail in CI. Use when a GitHub Actions run is red but the same tests are green on this machine, when the user says "works on my machine", or before pushing a guess to see if CI turns green.
---

# why-red

Applies the differences between this machine and the CI job one at a time, in temporary copies of the repository, and runs the tests until they fail the way CI does. It gives you a cause with pass and fail counts, so you do not have to push guesses.

If the why-red MCP server is connected, use its tools instead of the CLI: `list_differences`, `inspect_ci` and `find_cause` return the same facts, with a readable summary and JSON. The steps and rules below still apply.

## Steps

1. List the differences. This runs no tests.

   ```sh
   npx why-red --list
   ```

   Check the first line: it is the test command taken from the workflow. If it is the wrong one, add `-- <test command>` to every call, or choose with `--workflow <file> --job <id>`.

2. Find the cause. Add the failed run when you have its URL, so the result is matched against the tests that failed in CI.

   ```sh
   npx why-red --json --run <actions run URL>
   ```

   `--run` needs `GITHUB_TOKEN` or a signed-in `gh`. With a saved log, use `--log <file>`. The test suite runs about 5 to 15 times. For a slow suite, pass a command that runs only the failing test file.

3. Act on `verdict`:

   | verdict | Meaning | Next |
   | --- | --- | --- |
   | `found` | A difference makes the tests fail | Fix the cause with `matchesCi: true` first, or the first one |
   | `possible` | The tests depend on their order. CI's order is unknown | Report it as a weak spot, not as the reason |
   | `not_reproduced` | No tested difference matters | Read `notes` for what was not tested. Do not invent a cause |
   | `fails_locally` | It fails here with nothing changed | Debug it as a normal failure |
   | `flaky` | It passes and fails here with nothing changed | Fix the flakiness first |

4. Fix the code or the workflow. Then run why-red again with the same arguments. The fix holds when that cause is gone and the tests still pass here.

## Rules

- Do not make CI green by changing its settings to match this machine (for example setting `TZ` in the workflow) unless the user wants that. The code usually has the bug.
- `proven: false` means the change only fails some of the time. Say so.
- Quote the counts (`with`, `without`) and the `reproduce` command when you report the cause.
- It runs the project's own test, install and build commands. Do not use it on a repository you do not trust.
