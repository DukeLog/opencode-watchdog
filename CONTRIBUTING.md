# Contributing

The plugin has no runtime dependencies. The tools below are dev dependencies only, pinned by
`package-lock.json`.

## Setup

Node 20 or newer (coverage needs Node 22.8 or newer; CI checks with Node 24).

```sh
npm ci
```

## Commands

| command | what it does |
|---|---|
| `npm run check` | everything CI checks besides the tests: `lint`, `format:check`, `typecheck` |
| `npm run lint` | ESLint, correctness rules only; any warning fails |
| `npm run format` | formats the code with Prettier (`format:check` only checks) |
| `npm run typecheck` | `tsc --noEmit` over the files that opt in, see below |
| `npm test` | the whole suite, the tests with real shells included |
| `npm run test:unit` | the tests on fakes only: a few seconds |
| `npm run test:integration` | the tests with real files, shells and processes (`test/io.test.js`, `test/processes.test.js`) |
| `npm run test:coverage` | the whole suite with coverage of `src/`; fails below the thresholds in `package.json` |

Before a pull request: `npm run check` and `npm test`.

## The tests with real shells

`test/io.test.js` runs the guard of a kill-limited command for real. It needs macOS or Linux, `ps`, and
`/bin/sh`; it is skipped on Windows. It tests every shell the guard supports that is installed (`sh`,
`bash`, `zsh`, `dash`, `ash`), each executable once, so the more of them a machine has, the more it
checks. CI installs zsh for that reason.

The tests start processes in groups of their own and kill every one of them when the test ends,
whatever way it ends. Every wait has a deadline: a guard that misbehaves fails a test with the
processes of its group in the message, it does not hang the run. Looking at processes with `ps` has a
deadline as well (`test/processes.test.js` checks that). The whole file takes about 45 seconds.

## Type checks

`npm run typecheck` checks only the files that start with `// @ts-check`: for now `src/io.js`,
`src/stream.js` and `test/helpers/processes.js`. The rest is not type-checked yet. A file opts in with
that line and JSDoc types where the inference needs them.

## CI

`.github/workflows/ci.yml` runs on every pull request and on every push to `main`:

| job | what it runs |
|---|---|
| `quality` | `npm ci`, lint, format check, typecheck (Node 24) |
| `test (Node 20)`, `test (Node 22)` | `npm test` on Ubuntu |
| `test (Node 24)` | `npm run test:coverage` on Ubuntu; the coverage table is in the job summary |

macOS is not checked on pull requests: its runners can wait in the queue until they are cancelled.
`.github/workflows/macos.yml` runs the suite on macOS every Monday, and by hand:

```sh
gh workflow run macos.yml --ref main
gh run list --workflow macos.yml --limit 1
```

Dependabot proposes updates of the actions and the dev dependencies once a week.

## Style

Prettier formats JavaScript, JSON and YAML (`.prettierrc.json`); Markdown is laid out by hand. Comments
in code say what and why, in English, briefly.
