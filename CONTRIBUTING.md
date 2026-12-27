# Contributing to why-red

Bug reports, reproductions from real CI differences, and small focused pull requests are all welcome.

## Reporting a difference why-red missed

Open an issue with:

- the workflow file, or the step that matters,
- the test command,
- what CI did and what your machine did,
- the output of `npx why-red --list`.

Remove secrets and private code first.

## Running the tests

Needs Node.js 20.11 or newer and Git.

```sh
npm install
npm test
```

The examples build small repositories under `examples/out/` and check each one end to end, so the full suite takes a couple of minutes.

## The ground rule for a cause

A difference is only reported as a cause when the tests fail every time with it and pass every time without it (3 runs each by default). Test order is reported as possible. Keep this rule when you add a new kind of difference.

## Adding a difference

1. Add it to `src/differences.mjs`.
2. Add unit tests in `test/units.test.mjs`.
3. Add an example in `examples/` that fails because of it (see `examples/build.mjs`).
