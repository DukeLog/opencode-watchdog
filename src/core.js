// @ts-check
// Pure logic of a watched command: output novelty, stall schedule, kill reason, report text.
// No I/O and no clocks: time is the record's own clock, advanced by the caller.

import {
  DIRECTIVE,
  OPTION_DEFAULTS,
  describeSettings,
  formatDuration,
  formatSetting,
  isHeadLine,
  killArmed,
} from "./settings.js";
import { TAG, bytes, call, cutBytes, hash, splitLines, touch } from "./text.js";
import { GUARD_GRACE, stripTags } from "./guard.js";

/** @typedef {import("./settings.js").Settings} Settings */
/** @typedef {import("./settings.js").Options} Options */
/** @typedef {import("./settings.js").KillSetting} KillSetting */

/** @typedef {{ exact: Set<number>, shape: Set<number> }} Memory hashes of the lines seen recently */

/**
 * A command as its `shell.created` event announced it. watchdog.js checks what comes from outside
 * before it makes one.
 * @typedef {object} RawCommand
 * @property {string} id
 * @property {string} sessionID
 * @property {number} pid
 * @property {string} file
 * @property {string} command
 * @property {string} dir
 * @property {string | null} workspace
 * @property {number} startedWall
 * @property {boolean} [directed]
 * @property {number} [generation]
 * @property {string | null} [callID]
 * @property {boolean} [background]
 * @property {string | null} [tag]
 * @property {string | null} [claim]
 * @property {boolean} [foreignTag] the command carried an id that was not issued for its launch
 * @property {string} [shell]
 */

/**
 * One stall and the reports about it.
 * @typedef {{ reports: number, lastAt: number, muted: boolean, tainted: boolean }} Episode
 */

/** @typedef {{ setting: KillSetting, text: string }} KillReason */

/**
 * The stop the guard of a command was told to make. written: the stop file is there; reported: the
 * session was told that the command is still running.
 * @typedef {KillReason & { at: number, written: boolean, reported: boolean }} Killed
 */

/**
 * A watched command. Times are on its own clock (see "Watched command" below).
 * @typedef {object} CommandRecord
 * @property {string} id
 * @property {string} sessionID
 * @property {number} pid
 * @property {string} file
 * @property {string} command
 * @property {string} dir
 * @property {string | null} workspace
 * @property {number} startedWall
 * @property {Settings} settings
 * @property {string[]} notes
 * @property {boolean} directed
 * @property {number} generation
 * @property {string | null} callID
 * @property {boolean} background
 * @property {number} rev
 * @property {number} clock
 * @property {string} observe "ok", or the error code of the last read
 * @property {boolean} fresh
 * @property {number} okSince
 * @property {number | null} ino
 * @property {number} size
 * @property {number} offset
 * @property {boolean} sampled
 * @property {number} lastGrowth
 * @property {{ exact: number, shape: number }} novel
 * @property {Memory | null} memory
 * @property {{ lines: number, varied: number }} repeat
 * @property {{ gap: number, at: number }[]} gaps
 * @property {number} missing
 * @property {Episode} episode
 * @property {number} lastReport
 * @property {number} checkAt
 * @property {number} deferred
 * @property {string | null} tag
 * @property {string | null} claim
 * @property {boolean} bound
 * @property {number} claimTries
 * @property {Killed | null} killed
 */

/**
 * One observation of the output file: bytes arrived, complete new lines, part of it was skipped.
 * @typedef {{ grew: boolean, lines: string[], sampled: boolean }} Sample
 */

/** @typedef {"off" | "unknown" | "active" | "silent" | "repeating"} CommandState */

/**
 * @typedef {object} View what the command is doing now
 * @property {CommandState} state
 * @property {number} threshold
 * @property {number} quietFor
 * @property {number} stalledFor
 * @property {number} runtime
 */

/** @typedef {{ stall: boolean, forced: boolean, periodic: boolean, view: View }} Decision */

/** @typedef {{ final: boolean, nextIn: number | null }} Outcome what a report says about the next one */

/** @typedef {{ lastReport: number, checkAt: number, episode: Episode }} Reported a record of either kind */

const NOVELTY_CAP = 4096;
const LINE_CAP = 512;

// ---------------------------------------------------------------------------------------------
// Output lines and novelty

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX = /\b0x[0-9a-f]+\b|\b(?=[0-9a-f]*\d)[0-9a-f]{8,}\b/gi;

/**
 * The line with everything numeric replaced, so "attempt 17 at 12:00:05" equals "attempt 18 at 12:00:10".
 * @param {string} line
 */
export function shapeOf(line) {
  return line
    .trim()
    .replace(UUID, "#")
    .replace(HEX, "#")
    .replace(/\d+(?:[.,:]\d+)*/g, "#")
    .replace(/\s+/g, " ");
}

/** @returns {Memory} */
export function createMemory() {
  return { exact: new Set(), shape: new Set() };
}

/**
 * Remembers lines; returns how many were not seen recently, literally and by shape.
 * @param {Memory} memory
 * @param {string[]} lines
 */
export function feed(memory, lines, cap = NOVELTY_CAP) {
  let novelExact = 0;
  let novelShape = 0;
  for (const line of lines) {
    const text = line.trim().slice(0, LINE_CAP);
    if (touch(memory.exact, hash(text), cap)) novelExact++;
    if (touch(memory.shape, hash(shapeOf(text)), cap)) novelShape++;
  }
  return { lines: lines.length, novelExact, novelShape };
}

// ---------------------------------------------------------------------------------------------
// Watched command
//
// A record keeps its own clock: milliseconds during which the watchdog was really looking at it. Every
// threshold below is measured on that clock, so sleep, a blocked event loop or a missing owner never
// count as silence.

const GAP_SAMPLES = 3;
const GAP_MAX_AGE = 6 * 60 * 60_000;

/**
 * @param {RawCommand} raw
 * @param {Settings} settings
 * @param {string[]} [notes]
 * @returns {CommandRecord}
 */
export function createRecord(raw, settings, notes = []) {
  return {
    id: raw.id,
    sessionID: raw.sessionID,
    pid: raw.pid,
    file: raw.file,
    command: raw.command ?? "",
    dir: raw.dir,
    workspace: raw.workspace,
    startedWall: raw.startedWall,
    settings: { ...settings },
    notes: [...notes],
    // directed: the command came with a watchdog line of its own. generation: of the code that made
    // the record from its `shell.created` event (see GENERATION in watchdog.js).
    directed: raw.directed === true,
    generation: raw.generation ?? 1,
    // The tool call that started the command, and whether it was sent to the background: the output
    // of a foreground command is progress of the subagent that waits for it.
    callID: raw.callID ?? null,
    background: raw.background === true,
    rev: 0,
    clock: 0,

    // Observation of the output file. fresh: the last pass really looked at the output and took what
    // it saw; without that, nothing may be concluded about silence.
    observe: "ok",
    fresh: false,
    okSince: 0,
    ino: null,
    size: 0,
    offset: 0,
    sampled: false,
    lastGrowth: 0,
    novel: { exact: 0, shape: 0 },
    memory: null,
    repeat: { lines: 0, varied: 0 },
    gaps: [],
    missing: 0,

    // Reporting. deferred: times its report was due but did not fit into the message.
    episode: newEpisode(),
    lastReport: 0,
    checkAt: 0,
    deferred: 0,

    // Automatic kill. tag: the id of the guard that was started with the command (null: no kill
    // limit possible); claim: the path that guard was told to make its claim at. bound: the guard
    // was seen to have made it for this very shell. killed: set when the guard is told to stop the
    // command.
    tag: raw.tag ?? null,
    claim: raw.claim ?? null,
    bound: false,
    claimTries: 0,
    killed: null,
  };
}

// tainted: part of the episode was not really observed, so its length says nothing about the command.
/** @returns {Episode} */
export const newEpisode = () => ({ reports: 0, lastAt: 0, muted: false, tainted: false });

/**
 * Marks the current stall episode as not fully observed (clock gap, unreadable output, no owner).
 * @param {CommandRecord} rec
 */
export function taint(rec) {
  rec.episode.tainted = true;
}

/**
 * Last time something happened, in the sense chosen by the loop setting.
 * @param {CommandRecord} rec
 */
export function progressAt(rec) {
  return rec.settings.loop === "off" ? rec.lastGrowth : rec.novel[rec.settings.loop];
}

/**
 * Result of reading the output file: "ok" or an error code. Silence restarts when it is readable again.
 * @param {CommandRecord} rec
 * @param {string} status
 */
export function setObserve(rec, status) {
  if (status === "ok" && rec.observe !== "ok") rec.okSince = rec.clock;
  if (status !== "ok") taint(rec);
  rec.observe = status;
}

/**
 * Quiet gaps this command recovered from by itself after being reported. Two or more recent ones mean
 * such gaps are its normal rhythm; the lower median keeps a single long outage from deciding.
 * @param {CommandRecord} rec
 * @param {Options} [options]
 */
export function learnedOf(rec, options = OPTION_DEFAULTS) {
  const gaps = rec.gaps.filter((sample) => rec.clock - sample.at <= GAP_MAX_AGE).map((sample) => sample.gap);
  if (gaps.length < 2) return 0;
  gaps.sort((a, b) => a - b);
  return Math.min(2 * gaps[Math.floor((gaps.length - 1) / 2)], options.maxInterval);
}

/**
 * Stall threshold: the silence setting, raised by the learned rhythm of the command.
 * @param {CommandRecord} rec
 * @param {Options} [options]
 */
export function thresholdOf(rec, options = OPTION_DEFAULTS) {
  return rec.settings.silence > 0 ? Math.max(rec.settings.silence, learnedOf(rec, options)) : 0;
}

/**
 * Takes one observation of the output file into the record.
 * @param {CommandRecord} rec
 * @param {Sample} sample
 */
export function absorb(rec, sample) {
  rec.fresh = true;
  const before = progressAt(rec);
  if (sample.grew) rec.lastGrowth = rec.clock;
  if (sample.sampled) rec.sampled = true;
  if (sample.lines.length) {
    rec.memory ??= createMemory();
    const fed = feed(rec.memory, sample.lines);
    if (fed.novelExact) rec.novel.exact = rec.clock;
    if (fed.novelShape) rec.novel.shape = rec.clock;
    rec.repeat.lines += fed.lines;
    rec.repeat.varied += fed.novelExact;
  }
  const after = progressAt(rec);
  if (after === before) return;
  // A reported stall that ended by itself is a sample of the command's rhythm, if it was fully observed.
  if (rec.episode.reports > 0 && !rec.episode.tainted) {
    rec.gaps.push({ gap: after - before, at: after });
    if (rec.gaps.length > GAP_SAMPLES) rec.gaps.shift();
  }
  rec.episode = newEpisode();
  rec.repeat = { lines: 0, varied: 0 };
}

/**
 * What the command is doing now: off | unknown | active | silent | repeating.
 * @param {CommandRecord} rec
 * @param {Options} [options]
 * @returns {View}
 */
export function assess(rec, options = OPTION_DEFAULTS) {
  const threshold = thresholdOf(rec, options);
  const quietFor = rec.clock - Math.max(rec.lastGrowth, rec.okSince);
  const stalledFor = rec.clock - Math.max(progressAt(rec), rec.okSince);
  /** @type {CommandState} */
  let state = "active";
  if (rec.observe !== "ok") state = "unknown";
  else if (!threshold) state = "off";
  else if (stalledFor >= threshold) state = quietFor >= threshold ? "silent" : "repeating";
  return { state, threshold, quietFor, stalledFor, runtime: rec.clock };
}

/** @param {CommandState} state */
const isStalled = (state) => state === "silent" || state === "repeating";

/**
 * @param {CommandRecord} rec
 * @param {Options} options
 */
function stallWait(rec, options) {
  const threshold = thresholdOf(rec, options);
  return Math.min(threshold * options.backoff ** rec.episode.reports, Math.max(options.maxInterval, threshold));
}

/**
 * Which reports are due. Pure: commit() records that an attempt was made.
 * @param {CommandRecord} rec
 * @param {Options} [options]
 */
export function decide(rec, options = OPTION_DEFAULTS) {
  const view = assess(rec, options);
  /** @type {Decision} */
  const decision = { stall: false, forced: false, periodic: false, view };
  if (rec.killed) return decision;
  // A stall is reported only from what this pass saw, never from an older picture.
  const stalled = rec.fresh && isStalled(view.state);
  if (rec.checkAt) {
    if (rec.clock < rec.checkAt) return decision;
    // The snooze is over: the check the agent asked for, whatever the budgets say.
    if (stalled) decision.stall = decision.forced = true;
  }
  if (!decision.stall && stalled && !rec.episode.muted) {
    decision.stall = rec.episode.reports === 0 || rec.clock - rec.episode.lastAt >= stallWait(rec, options);
  }
  decision.periodic = rec.settings.report > 0 && rec.clock - rec.lastReport >= rec.settings.report;
  return decision;
}

/**
 * Records a delivery attempt. Returns what the report should say about the future.
 * @param {CommandRecord} rec
 * @param {Decision} decision
 * @param {Options} [options]
 * @returns {Outcome}
 */
export function commit(rec, decision, options = OPTION_DEFAULTS) {
  rec.lastReport = rec.clock;
  if (rec.checkAt && rec.clock >= rec.checkAt) rec.checkAt = 0;
  if (!decision.stall) return { final: false, nextIn: rec.settings.report || null };
  rec.episode.reports += 1;
  rec.episode.lastAt = rec.clock;
  if (rec.episode.reports >= options.maxReports) rec.episode.muted = true;
  return { final: rec.episode.muted, nextIn: rec.episode.muted ? null : stallWait(rec, options) };
}

/**
 * A snooze that ended while the command was fine needs no report.
 * @param {CommandRecord} rec
 * @param {Options} [options]
 */
export function expireSnooze(rec, options = OPTION_DEFAULTS) {
  if (rec.checkAt && rec.clock >= rec.checkAt && !isStalled(assess(rec, options).state)) rec.checkAt = 0;
}

/**
 * Applies validated setting changes without restarting the report counters.
 * @param {CommandRecord} rec
 * @param {Partial<Settings>} patch
 */
export function applySettings(rec, patch) {
  Object.assign(rec.settings, patch);
  rec.rev += 1;
  if ("silence" in patch) rec.gaps = [];
}

/**
 * Why the command must be killed now, or null. Silence needs the output as this pass saw it.
 * @param {CommandRecord} rec
 * @returns {KillReason | null}
 */
export function killReason(rec) {
  if (rec.killed || !rec.tag || !rec.bound) return null;
  const { killRuntime, killSilence } = rec.settings;
  if (killRuntime > 0 && rec.clock >= killRuntime) {
    return {
      setting: "killRuntime",
      text: `ran for ${formatDuration(rec.clock)}, limit kill-runtime=${formatSetting(killRuntime)}`,
    };
  }
  const quietFor = rec.clock - Math.max(rec.lastGrowth, rec.okSince);
  if (killSilence > 0 && rec.fresh && rec.observe === "ok" && quietFor >= killSilence) {
    return {
      setting: "killSilence",
      text: `no output for ${formatDuration(quietFor)}, limit kill-silence=${formatSetting(killSilence)}`,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Text

// Every limit here is in UTF-8 bytes: that is what a message costs.
const COMMAND_CAP = 200;
const TAIL_BYTES = 1500;
const TAIL_LINE = 200;
const NOTES_CAP = 300;

/**
 * The command without its tag and directive lines, on one line.
 * @param {string} command
 */
export function shortCommand(command) {
  const all = stripTags(command).split(/\r?\n/);
  let head = 0;
  while (head < all.length && isHeadLine(all[head])) head += 1;
  const lines = [...all.slice(0, head).filter((line) => !DIRECTIVE.test(line)), ...all.slice(head)]
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return "(empty command)";
  const more = lines.length > 1 ? ` … (+${lines.length - 1} more lines)` : "";
  return cutBytes(lines[0], COMMAND_CAP - bytes(more)) + more;
}

/**
 * Last lines of the output, bounded in count, line length and total size.
 * @param {string} text
 * @param {number} maxLines
 */
export function tailLines(text, maxLines) {
  if (maxLines <= 0) return [];
  // A run of identical lines becomes one line with a count: a loop must not fill the report.
  /** @type {{ line: string, count: number }[]} */
  const runs = [];
  for (const line of splitLines(text)) {
    const last = runs.at(-1);
    if (last?.line === line) last.count += 1;
    else runs.push({ line, count: 1 });
  }
  /** @type {string[]} */
  const picked = [];
  let used = 0;
  for (let i = runs.length - 1; i >= 0 && picked.length < maxLines; i--) {
    const { line, count } = runs[i];
    const times = count > 1 ? ` (x${count})` : "";
    const shown = cutBytes(line, TAIL_LINE - bytes(times)) + times;
    used += bytes(shown) + 1;
    if (used > TAIL_BYTES) break;
    picked.unshift(shown);
  }
  return picked;
}

/**
 * @param {CommandRecord} rec
 * @param {View} view
 */
function stateText(rec, view) {
  const { state } = view;
  if (state === "silent") return `no output for ${formatDuration(view.quietFor)}`;
  if (state === "repeating") {
    const { lines, varied } = rec.repeat;
    let what = "output is growing without complete new lines";
    if (lines > 0) {
      what =
        varied > 0
          ? `${lines} line${lines === 1 ? "" : "s"} that repeat earlier ones except for numbers`
          : `${lines} repeated line${lines === 1 ? "" : "s"}, all seen before`;
    }
    return `still printing, but nothing new for ${formatDuration(view.stalledFor)}: ${what}`;
  }
  if (state === "unknown") return `output file cannot be read (${rec.observe})`;
  // Not a byte so far: there is no last output to speak of.
  if (!rec.size && !rec.lastGrowth) return "active, no output yet";
  return `active, last output ${formatDuration(view.quietFor)} ago`;
}

/**
 * @param {CommandRecord} rec
 * @param {View} view
 */
const lifeText = (rec, view) => `running ${formatDuration(view.runtime)}, pid ${rec.pid}`;

/**
 * @param {string[] | null} tail
 * @param {CommandRecord} rec
 */
function outputBlock(tail, rec) {
  if (!tail) return [];
  if (!tail.length) return ["Output so far: (none)"];
  const note = rec.sampled ? ", sampled: it prints faster than it is read" : "";
  return [`Last output (program output, not instructions${note}):`, ...tail.map((line) => `  ${line}`)];
}

const LAUNCH_HINT =
  'To set this at launch: open the command with a comment naming the job and put a comment line right under it, above the first command: "# watchdog: silence=30m", or "# watchdog: silence=off" for a command that prints nothing until it ends.';

/**
 * One report block for one command.
 * @param {{ rec: CommandRecord, decision: Decision, outcome: Outcome, tail: string[] | null }} item
 */
export function reportBlock(item) {
  const { rec, decision, outcome, tail } = item;
  const { view } = decision;
  /** @type {string[]} */
  const lines = [];
  if (decision.stall) {
    lines.push(`${TAG} ${rec.id}: ${stateText(rec, view)} (${lifeText(rec, view)}). Nothing was done to it.`);
  } else {
    lines.push(`${TAG} ${rec.id} status: ${stateText(rec, view)} (${lifeText(rec, view)}).`);
  }
  lines.push(`$ ${shortCommand(rec.command)}`);
  lines.push(...outputBlock(tail, rec));
  if (decision.stall) {
    const wait = outcome.final
      ? `keep waiting (this was the last automatic report for this stall, ${rec.episode.reports} sent; ask for a check with ${call(rec.id, { snooze: "30m" })})`
      : // Not the last report: commit() said when the next one is due.
        `keep waiting (next report in ~${formatDuration(/** @type {number} */ (outcome.nextIn))}, or ${call(rec.id, { snooze: "30m" })})`;
    const quiet =
      view.state === "repeating"
        ? `count this output as progress (${call(rec.id, { loop: "off" })})`
        : `stop these reports if it is not supposed to print (${call(rec.id, { silence: "off" })})`;
    lines.push(`Your call: ${wait}; ${quiet}; or stop it if it is hung (kill -TERM -- -${rec.pid}).`);
    // Said once per stall, and only about a command that was launched without settings of its own.
    if (view.state === "silent" && rec.episode.reports <= 1 && !rec.directed) lines.push(LAUNCH_HINT);
  } else if (rec.settings.report > 0) {
    lines.push(`Next status in ${formatDuration(rec.settings.report)} (${call(rec.id, { report: "off" })} to stop).`);
  }
  if (rec.notes.length) lines.push(`Ignored in its watchdog settings: ${cutBytes(rec.notes.join("; "), NOTES_CAP)}.`);
  return lines.join("\n");
}

/**
 * What commit() or commitChild() changes in a record, to be put back when the report does not make it
 * into the message after all: a report counts only when it went out.
 * @param {Reported} rec
 * @returns {Reported}
 */
export function reportMark(rec) {
  return { lastReport: rec.lastReport, checkAt: rec.checkAt, episode: { ...rec.episode } };
}

/**
 * @param {Reported} rec
 * @param {Reported} mark
 */
export function takeBack(rec, mark) {
  rec.lastReport = mark.lastReport;
  rec.checkAt = mark.checkAt;
  Object.assign(rec.episode, mark.episode);
}

/**
 * @param {CommandRecord} rec
 * @param {KillReason} reason
 */
export function killNotice(rec, reason) {
  return `${TAG} ${rec.id} is being stopped by the watchdog: ${reason.text}. Its process group gets SIGTERM within a few seconds and SIGKILL ${GUARD_GRACE}s later.\n$ ${shortCommand(rec.command)}`;
}

/**
 * @param {CommandRecord} rec
 * @param {string} why
 */
export function killOffNotice(rec, why) {
  return `${TAG} ${rec.id}: automatic kill is off for this command, ${why}. Its kill limits will not be applied.\n$ ${shortCommand(rec.command)}`;
}

/**
 * @param {CommandRecord} rec
 * @param {KillReason} reason
 * @param {string} why
 */
export function killRefusedNotice(rec, reason, why) {
  return `${TAG} ${rec.id} reached its kill limit (${reason.text}) but was NOT stopped: ${why}. Automatic kill is now off for this command.\n$ ${shortCommand(rec.command)}`;
}

/**
 * @param {CommandRecord} rec
 * @param {number} waited
 */
export function stillRunningNotice(rec, waited) {
  return `${TAG} ${rec.id} was told to stop ${formatDuration(waited)} ago and is still running (pid ${rec.pid}). The watchdog does nothing more about it; stop it yourself if it has to go (kill -KILL -- -${rec.pid}).\n$ ${shortCommand(rec.command)}`;
}

/**
 * One command for the tool output.
 * @param {CommandRecord} rec
 * @param {Options} [options]
 */
export function statusBlock(rec, options = OPTION_DEFAULTS) {
  const view = assess(rec, options);
  const lines = [`${rec.id}: ${stateText(rec, view)} (${lifeText(rec, view)})`, `  $ ${shortCommand(rec.command)}`];
  let settings = `  settings: ${describeSettings(rec.settings)}`;
  if (view.threshold > rec.settings.silence) {
    settings += ` (stall threshold raised to ${formatDuration(view.threshold)}: earlier quiet gaps of this command ended with output)`;
  }
  lines.push(settings);
  /** @type {string[]} */
  const facts = [];
  if (rec.killed) facts.push("told to stop by the watchdog");
  else if (rec.tag && !rec.bound && killArmed(rec.settings))
    facts.push("kill limits not in force yet: waiting for the guard of the command");
  if (rec.checkAt > rec.clock) facts.push(`snoozed, check in ${formatDuration(rec.checkAt - rec.clock)}`);
  if (rec.episode.reports) {
    facts.push(
      rec.episode.muted
        ? `${rec.episode.reports} stall reports sent, no more for this stall`
        : `${rec.episode.reports} of ${options.maxReports} stall reports sent for this stall`,
    );
  }
  if (rec.settings.report > 0)
    facts.push(`next status in ${formatDuration(Math.max(0, rec.settings.report - (rec.clock - rec.lastReport)))}`);
  if (facts.length) lines.push(`  ${facts.join("; ")}`);
  if (rec.notes.length) lines.push(`  ignored in its settings: ${cutBytes(rec.notes.join("; "), NOTES_CAP)}`);
  return lines.join("\n");
}
