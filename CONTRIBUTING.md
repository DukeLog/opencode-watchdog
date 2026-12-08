# Contributing

The plugin has no runtime dependencies. The tools below are dev dependencies only, pinned by
`package-lock.json`.

## Issues

Bugs and feature requests go through the [issue forms](https://github.com/DukeLog/opencode-watchdog/issues/new/choose).
A security problem is reported privately, as [SECURITY.md](SECURITY.md) says, never in a public issue.
Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

## Setup

The plugin runs on Node 20 or newer. For development Node 24 is simplest, as in CI: the dev tools need
Node 20.19, 22.13 or newer, and coverage needs 22.8 or newer.

```sh
npm ci
```

## Commands

| command | what it does |
|---|---|
| `npm run check` | everything CI checks besides the tests: `lint`, `format:check`, `typecheck`, `knip` |
| `npm run lint` | ESLint, correctness rules only, regular expressions included (`eslint-plugin-regexp`); any warning fails |
| `npm run format` | formats the code with Prettier (`format:check` only checks) |
| `npm run typecheck` | `tsc --noEmit` over `src/` and `test/helpers/`, see below |
| `npm run knip` | Knip: exports, files and dependencies that nothing uses |
| `npm test` | the whole suite, the tests with real shells included |
| `npm run test:unit` | the tests on fakes only: a few seconds |
| `npm run test:integration` | the tests with real files, shells and processes (`test/io.test.js`, `test/processes.test.js`) |
| `npm run test:coverage` | the whole suite with coverage of `src/`; fails below the thresholds in `package.json` |

Before a pull request: `npm run check` and `npm test`.

## Code layout

| file | what is in it | imports |
|---|---|---|
| `src/settings.js` | durations, the settings of a command, its `# watchdog:` line, the options of the plugin | |
| `src/text.js` | text shared by both kinds of report: cleaning and cutting by bytes, the message they go out in; the hash and the LRU set of the records | settings |
| `src/guard.js` | the tag and guard lines of a kill-limited command | settings |
| `src/core.js` | a watched command: novelty of its output, the stall schedule, the kill reason, its report texts | settings, text, guard |
| `src/subagent.js` | a watched subagent: what its events mean, when it is stuck, its report texts | settings, text, core |
| `src/watchdog.js` | the registry of commands and subagents, the tick, delivery and the tool, behind an injectable `io` | all of the above |
| `src/io.js` | the real `io`: clocks, output files, the claims of guards, the log | |
| `src/stream.js` | following the event stream of the server | |
| `src/index.js` | the plugin entry | watchdog, io, stream |

The modules above `watchdog.js` are pure: no I/O and no clocks. Imports go one way, down this table.
The tests of a module are in the file of the same name in `test/`; those of `stream.js` are in
`index.test.js`, and `processes.test.js` checks the process helpers of the tests themselves.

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

`npm run typecheck` checks every file of `src/` and `test/helpers/` (`checkJs` in `tsconfig.json`), and
every one of them also opens with `// @ts-check`, so that an editor checks it too. The test files are
not type-checked.

The types are JSDoc. A shape is declared with `@typedef` in the module that owns it: `Settings` and
`Options` in `settings.js`, `CommandRecord` in `core.js`, `Child` and `ServerEvent` in `subagent.js`,
`IO` in `io.js`, `State` and `Instance` in `watchdog.js`, `PluginContext` in `index.js`. What comes
from outside (events, sessions, the tool input, `opencode.json`, thrown errors) is `unknown`, or an
object whose fields are, and is checked where it is read. There is no `@ts-ignore`; a cast
(`/** @type {…} */ (x)`) says in a comment why it holds.

## CI

`.github/workflows/ci.yml` runs on every pull request and on every push to `main`:

| job | what it runs |
|---|---|
| `quality` | `npm ci`, lint, format check, typecheck, Knip (Node 24) |
| `test (Node 20)`, `test (Node 22)` | `npm test` on Ubuntu |
| `test (Node 24)` | `npm run test:coverage` on Ubuntu; the coverage table is in the job summary |

macOS is not checked on pull requests: its runners can wait in the queue until they are cancelled.
`.github/workflows/macos.yml` runs the suite on macOS every Monday, and by hand. It asks for an Intel
runner (`macos-15-intel`): jobs for the arm64 ones (`macos-latest`) waited for capacity until they were
cancelled. By hand:

```sh
gh workflow run macos.yml --ref main
gh run list --workflow macos.yml --limit 1
```

Dependabot proposes updates of the actions and the dev dependencies once a week.

## Releases

A release is a version in `package.json` and a GitHub release with the tag `v<version>`; npm gets the
same version from CI.

1. A pull request sets the version: `npm version <x.y.z> --no-git-tag-version` changes `package.json`
   and `package-lock.json`. Merge it.
2. Release from `main`: `gh release create v<x.y.z> --target main --title v<x.y.z> --notes-file <notes>`
   (`--prerelease` for a prerelease).
3. `.github/workflows/publish.yml` starts on the published release. It fails unless the tag is
   `v` + the version in `package.json`, runs `npm run check` and `npm test`, and publishes
   `@dukelog/opencode-watchdog` to npm. A prerelease goes to the dist-tag `next`, everything else to
   `latest`, which is what `@dukelog/opencode-watchdog@latest` installs.

Publishing uses npm trusted publishing: npmjs.com accepts this workflow of this repository, by its file
name, and no npm token is stored in GitHub. npm adds a provenance statement (which commit, which
workflow) to every version the workflow publishes. The trusted publisher in the package settings on
npmjs.com is `DukeLog` / `opencode-watchdog` / `publish.yml`, with no environment, allowed to run
`npm publish`. If the workflow file is renamed or moved to another repository, delete it there and
create a new one. A new trusted publisher expires unless the workflow publishes with it within two days:
create one only when a release is about to be made.

The first version, 0.3.0, is published by hand from `main` after this workflow was added, because npm
sets a trusted publisher only for a package that already exists. Its `src/` is that of the tag
`v0.3.0`, its README and package metadata are newer, and it has no provenance. Publishing access in the
package settings is "Require two-factor authentication and disallow tokens"; trusted publishing is not
affected by it.

A failed publish leaves the GitHub release as it is. When the cause is outside the repository (the
trusted publisher on npmjs.com, the registry), fix it and re-run the failed job: it builds the same tag.
When the cause is in the release itself (the tag and the version differ, a check fails), the fix needs a
new version. A version that is on npm cannot be published again, even after it is unpublished.

## Style

Prettier formats JavaScript, JSON and YAML (`.prettierrc.json`); Markdown is laid out by hand. Comments
in code say what and why, in English, briefly.
