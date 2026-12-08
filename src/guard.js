// @ts-check
// How a command is killed.
//
// The watchdog never sends a signal. Telling which process a pid belongs to cannot be done safely from
// outside: pids are given out again, and what `ps` says is already old when it is read. Instead, a
// command that is launched with a kill limit gets two lines and one variable in its environment:
//
//     # opencode-watchdog:<id>                  a random id, new for every launch
//     ( '/bin/sh' '-c' '…' … & ); … # opencode-watchdog guard
//     OPENCODE_WATCHDOG_CLAIM=<claims>/<id>     in the environment of that one launch
//
// The two lines go below the head of the command (the comment lines it opens with), so they still run
// before anything of the command does, and the first line of the command stays the one its author
// wrote: that line is what lists of running commands show.
//
// The second line starts a guard: a small loop in a plain /bin/sh, in the command's own process group.
// The guard
//   - takes the path of its claim from the environment. The text of a command can be copied and run
//     again anywhere; the environment of one launch goes nowhere by itself, and the line removes the
//     variable from the command's shell at once, so that not even the command's own children
//     inherit it;
//   - goes on only if it is a member of the process group led by the command's shell;
//   - makes its claim by creating the file <claim>.pid with the pid of the command's shell in it.
//     Only the first to try can: the file is created by the shell itself with no-clobber on, which
//     is one exclusive open. (Not by `mkdir`: the one of uutils, on newer Ubuntu, lets two callers
//     both succeed.)
//   - waits for the file <claim>.stop. When the watchdog creates it, the guard sends SIGTERM and, a
//     few seconds later, SIGKILL to the process group it is in.
// As long as the guard lives, that group exists and its id cannot be given to anything else. So a
// guard can only ever stop the group it was started in, whatever happens to pids, clocks or events.
// This holds for commands launched through the hook. It is not a defence against somebody who hands
// the environment of one launch to another process on purpose; that person can stop the command anyway.
//
// Nothing in the line depends on the user's shell setup: every word is quoted (no alias applies),
// /bin/sh is called by its path, and inside it the tools (ps, tr, sleep) are found on the system's
// default path, past any function of the same name.
//
// The guard is started from a subshell that exits at once, so it is not a job of the command: `wait`,
// `jobs` and `$!` do not see it. It leaves when the command's shell is gone or its claim is removed.

import { isHeadLine, killArmed, parseDirective, resolveSettings, shellName } from "./settings.js";

/** @typedef {import("./settings.js").Settings} Settings */

/**
 * How often the guard looks for its stop file, and how long it waits between SIGTERM and SIGKILL:
 * whole seconds. Tests make them short.
 * @typedef {{ poll?: number, grace?: number }} GuardTiming
 */

/** @typedef {{ start: number, end: number, text: string }} HeadLine */

// Shells that can run the guard line of a kill limit (see addTag): the ones it was tested in.
const TAG_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ash"]);

const TAG_PREFIX = "# opencode-watchdog:";
const GUARD_MARK = " # opencode-watchdog guard";
export const CLAIM_ENV = "OPENCODE_WATCHDOG_CLAIM";
// The same under the name of 0.1.x (opencode-shell-watchdog). Never put in, always taken out: an id is
// never taken from input, whichever version's name it carries.
export const LEGACY_CLAIM_ENV = "SHELL_WATCHDOG_CLAIM";
const LEGACY_GUARD_MARK = " # shell-watchdog guard";
const TAG_LINE = /^# (?:opencode|shell)-watchdog:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
export const GUARD_POLL = 3;
export const GUARD_GRACE = 5;

/** @param {string} tag */
export const tagLine = (tag) => `${TAG_PREFIX}${tag}`;

/**
 * What the guard runs, for /bin/sh; $1 is the pid of the command's shell. One line, and no single
 * quote in it: it travels inside a pair of them. poll, grace: whole seconds.
 * @param {GuardTiming} [timing]
 */
export function guardScript({ poll = GUARD_POLL, grace = GUARD_GRACE } = {}) {
  const stop = `command kill -TERM "-$1"; command -p sleep ${grace} || exit 0; command kill -KILL "-$1"; exit 0`;
  return [
    `d=$${CLAIM_ENV}`,
    `command test -n "$d" || exit 0`,
    `unset ${CLAIM_ENV}`,
    `trap "" TERM`,
    // Own process group, as ps knows it: it has to be the one led by the command's shell.
    `g=$(command -p ps -o pgid= -p "$$" | command -p tr -d "[:space:]")`,
    `command test "$g" = "$1" || exit 0`,
    // The claim: created only if it is not there yet, by the shell's own exclusive open.
    `set -C`,
    `{ command echo "$1" > "$d.pid"; } 2>/dev/null || exit 0`,
    `set +C`,
    `while command kill -0 "$1" 2>/dev/null && command test -e "$d.pid"; do if command test -e "$d.stop"; then ${stop}; fi; command -p sleep ${poll} || exit 0; done`,
  ].join("; ");
}

/** @param {string} script */
const guardAround = (script, env = CLAIM_ENV, mark = GUARD_MARK) =>
  `( '/bin/sh' '-c' '${script}' 'sh' "$$" <'/dev/null' >'/dev/null' 2>&1 & ); 'unset' '${env}'${mark}`;

/**
 * The line that starts the guard of a command and takes the claim out of the command's own environment.
 * @param {GuardTiming} [timing]
 */
export function guardLine(timing) {
  return guardAround(guardScript(timing));
}

// A whole line as guardLine() makes it, whatever its script says, in this version's form or in that of
// 0.1.x. Told by all of its text, not by how it ends: a line of the command's author is never taken for one.
const GUARD_LINES = [
  [CLAIM_ENV, GUARD_MARK],
  [LEGACY_CLAIM_ENV, LEGACY_GUARD_MARK],
].map(
  ([env, mark]) =>
    new RegExp(
      `^${guardAround("\0", env, mark)
        .split("\0")
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^'\\n]*")}\\r?\\n`,
    ),
);

/**
 * The head of a command as whole lines, each with its place in the text; `end` is past the newline.
 * @param {string} text
 */
function headOf(text) {
  /** @type {HeadLine[]} */
  const lines = [];
  for (let at = 0; ;) {
    const newline = text.indexOf("\n", at);
    if (newline < 0) break;
    const line = text.slice(at, newline).replace(/\r$/, "");
    if (!isHeadLine(line)) break;
    lines.push({ start: at, end: newline + 1, text: line });
    at = newline + 1;
  }
  return lines;
}

/**
 * Puts the tag line and the guard line below the head of a command.
 * @param {unknown} command
 * @param {string} tag
 * @param {GuardTiming} [timing]
 */
export function addTag(command, tag, timing) {
  const text = String(command ?? "");
  const at = headOf(text).at(-1)?.end ?? 0;
  return `${text.slice(0, at)}${tagLine(tag)}\n${guardLine(timing)}\n${text.slice(at)}`;
}

/**
 * Takes the tag lines out of a command: { tag, command }. tag is null when there is none. A tag is a
 * whole line of the head, under this version's name or that of 0.1.x; when there are several, the
 * last one counts and all of them go. With every
 * tag line goes one guard line, if it is what follows the head, and never a line more: what
 * addTag() put in comes out, and nothing else does.
 * @param {unknown} command
 * @returns {{ tag: string | null, command: string }}
 */
export function splitTag(command) {
  const text = String(command ?? "");
  const head = headOf(text);
  let tag = null;
  let tags = 0;
  let kept = "";
  for (const line of head) {
    const match = TAG_LINE.exec(line.text);
    if (match) {
      tag = match[1].toLowerCase();
      tags += 1;
    } else kept += text.slice(line.start, line.end);
  }
  if (tag === null) return { tag: null, command: text };
  let rest = text.slice(head[head.length - 1].end);
  for (; tags > 0; tags--) {
    const guard = GUARD_LINES.map((pattern) => pattern.exec(rest)).find(Boolean);
    if (!guard) break;
    rest = rest.slice(guard[0].length);
  }
  return { tag, command: kept + rest };
}

/**
 * The command without any tag lines it came with: an id is never taken from input.
 * @param {unknown} command
 */
export function stripTags(command) {
  let text = String(command ?? "");
  for (let split = splitTag(text); split.tag; split = splitTag(text)) text = split.command;
  return text;
}

/**
 * Should a command about to be launched get a guard? Only when a kill limit is armed for it.
 * @param {string} command
 * @param {unknown} shell
 * @param {Settings} defaults
 * @param {string} platform
 */
export function wantsTag(command, shell, defaults, platform) {
  if (platform === "win32" || !TAG_SHELLS.has(shellName(shell))) return false;
  const directive = parseDirective(command, shell);
  return !directive.off && killArmed(resolveSettings(defaults, directive).settings);
}
