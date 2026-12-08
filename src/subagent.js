// @ts-check
// Subagents
//
// A subagent (child) is a session with a parent. Nothing of it is read: what it does is learned from
// the events of the server (model steps, tool calls, retries, compaction, permission requests) and
// from the output of a foreground shell command of its open tool call. Like a command, a child keeps
// its own clock of observed time, and every threshold here is measured on it. Reports about a child
// go to its parent, never to the child itself.

import { OFF_WORDS, OPTION_DEFAULTS, formatDuration, formatSetting, parseDuration } from "./settings.js";
import { TAG, bytes, call, cleanText, hash, touch } from "./text.js";
import { newEpisode } from "./core.js";

/** @typedef {import("./settings.js").Options} Options */
/** @typedef {import("./core.js").Episode} Episode */
/** @typedef {import("./core.js").Outcome} Outcome */

/**
 * An event of the server, as far as the watchdog reads it. All of it comes from outside: every field
 * is checked where it is used.
 * @typedef {object} ServerEvent
 * @property {unknown} [id]
 * @property {unknown} [type]
 * @property {EventData} [data]
 * @property {EventLocation | null} [location]
 * @property {unknown} [created]
 */
/** @typedef {Record<string, unknown>} EventData */
/** @typedef {{ directory?: unknown, workspaceID?: unknown }} EventLocation where an event says it happened */

/** @typedef {{ silence: number, loop: boolean }} ChildSettings */

/** @typedef {"running" | "idle" | "unknown"} ChildPhase */

/**
 * A subagent as its creation, or a lookup of its session, made it known.
 * @typedef {object} RawChild
 * @property {string} id
 * @property {string} parentID
 * @property {unknown} [agent] from outside: shown cleaned
 * @property {unknown} [title] from outside: shown cleaned
 * @property {string | null} [parentDir]
 * @property {string | null} [parentWorkspace] undefined: not known
 * @property {ChildPhase} [phase]
 */

/**
 * An open tool call. json: canonical JSON of its input, if small; shown: a short text of the input;
 * print: name and json, what tells two calls apart; meta: hash of its last progress metadata.
 * @typedef {object} Call
 * @property {string} id
 * @property {string | null} message
 * @property {string | null} name
 * @property {string | null} json
 * @property {string | null} shown
 * @property {number} inputTimeout
 * @property {string | null} print
 * @property {number} at
 * @property {number} timeout
 * @property {number | null} meta
 */

/** @typedef {{ id: string, at: number, token: boolean, ended: boolean }} Step the latest model step */

/**
 * A run of identical calls with identical results.
 * @typedef {{ print: string, result: number, count: number, since: number, last: number, text: string }} Series
 */

/** @typedef {{ type: string, status: number | null, message: string }} RetryError */

/**
 * Retries of the model request in this episode.
 * @typedef {{ count: number, since: number, attempt: number, at: number | null, error: RetryError }} Retry
 */

/**
 * What the reports of an episode were about (see newChildEpisode).
 * @typedef {Episode & { silenceAt: number | null, series: Series | null, retry: Retry | null }} ChildEpisode
 */

/**
 * A watched subagent. Times are on its own clock of observed time.
 * @typedef {object} Child
 * @property {string} id
 * @property {string} parentID
 * @property {unknown} agent
 * @property {unknown} title
 * @property {string | null} parentDir
 * @property {string | null | undefined} parentWorkspace
 * @property {ChildSettings} settings
 * @property {number} rev
 * @property {number} clock
 * @property {ChildPhase} phase
 * @property {number} turnAt
 * @property {Step | null} step
 * @property {Set<string>} messages
 * @property {Set<string>} ended
 * @property {Map<string, Call>} calls
 * @property {Set<string>} closed
 * @property {Map<string, { at: number, action: string }>} permissions
 * @property {number | null} compacting
 * @property {number} progressAt
 * @property {{ text: string, at: number }} activity
 * @property {Series | null} series
 * @property {Retry | null} retry
 * @property {ChildEpisode} episode
 * @property {number} lastReport
 * @property {number} checkAt
 * @property {number} deferred
 */

/** @typedef {"retry" | "loop" | "silence"} Reason */

/**
 * @typedef {object} ChildView what is wrong with the child now
 * @property {Reason | null} reason
 * @property {Reason[]} reasons
 * @property {number} threshold
 * @property {number} stalledFor
 * @property {number} runtime
 */

/** @typedef {{ stall: boolean, forced: boolean, periodic: boolean, view: ChildView }} ChildDecision */

/** @typedef {{ quietFor: number }} Foreground the foreground command of the child's open call */

const HOUR = 60 * 60_000;
const PRINT_CAP = 4096;
const CLOSED_CAP = 256;
const ENDED_CAP = 64;
const MESSAGES_CAP = 64;
const NAME_CAP = 60;
const TITLE_CAP = 120;
const ERROR_CAP = 300;
const CALL_TEXT_CAP = 160;

/** @type {Readonly<ChildSettings>} */
export const CHILD_SETTING_DEFAULTS = Object.freeze({ silence: OPTION_DEFAULTS.subagentSilence, loop: true });

/**
 * Settings of a new child: what the options of its parent's location say.
 * @param {Options} [options]
 * @returns {ChildSettings}
 */
export function childSettings(options = OPTION_DEFAULTS) {
  return { silence: options.subagentSilence, loop: true };
}

/**
 * Validates settings for a child, as [name, value] pairs: silence (a duration or off) and loop (on or
 * off). Returns { patch, errors } like parseSettings.
 * @param {[string, unknown][]} pairs
 */
export function parseChildSettings(pairs) {
  /** @type {Partial<ChildSettings>} */
  const patch = {};
  /** @type {string[]} */
  const errors = [];
  for (const [key, value] of pairs) {
    if (key === "silence") {
      const ms = parseDuration(value);
      if (ms === undefined) errors.push(`silence needs a duration like 30m, or off, not "${value}"`);
      else patch.silence = ms;
    } else if (key === "loop") {
      const text = String(value).trim().toLowerCase();
      if (value === true || ["on", "true", "yes"].includes(text)) patch.loop = true;
      else if (value === false || OFF_WORDS.has(text)) patch.loop = false;
      else errors.push(`loop of a subagent must be on or off, not "${value}"`);
    } else errors.push(`${key} cannot be set for a subagent`);
  }
  return { patch, errors };
}

/**
 * @param {RawChild} raw
 * @param {ChildSettings} [settings]
 * @returns {Child}
 */
export function createChild(raw, settings = CHILD_SETTING_DEFAULTS) {
  return {
    id: raw.id,
    parentID: raw.parentID,
    agent: raw.agent ?? "",
    title: raw.title ?? "",
    // Where its parent is: the instance of the parent's location owns the record. parentWorkspace
    // undefined: not known, any workspace of that directory will do.
    parentDir: raw.parentDir ?? null,
    parentWorkspace: raw.parentWorkspace,
    settings: { ...settings },
    rev: 0,
    clock: 0,

    // running: a turn is going on; idle: the turn is over (background commands may still run);
    // unknown: found in the middle of something, nothing known yet.
    phase: raw.phase ?? "unknown",
    turnAt: 0,
    step: null, // { id, at, token, ended }: the latest model step
    messages: new Set(), // assistant messages of the current turn
    ended: new Set(), // assistant messages of turns that are over: their late events change nothing
    calls: new Map(), // `${assistantMessageID}/${id}` -> open tool call
    closed: new Set(), // keys of calls that are over
    permissions: new Map(), // requestID -> { at, action }
    compacting: null, // clock at which a compaction started
    progressAt: 0,
    activity: { text: "nothing seen yet", at: 0 },
    series: null, // run of identical calls with identical results, see feedSeries
    retry: null, // { count, since, attempt, at, error }: retries of the model request in this episode

    episode: newChildEpisode(),
    lastReport: 0,
    checkAt: 0,
    deferred: 0,
  };
}

// What the reports of an episode were about: the progress mark of a silence, the run of a loop, the
// run of retries. The episode is over when every one of them is.
/** @returns {ChildEpisode} */
const newChildEpisode = () => ({ ...newEpisode(), silenceAt: null, series: null, retry: null });

/**
 * Ends a reported episode as soon as what was reported is over, without waiting for the next pass:
 * with a threshold shorter than a tick, a new stall could follow before a pass sees the recovery.
 * @param {Child} child
 */
function endEpisodeIfOver(child) {
  const { episode } = child;
  if (!episode.reports) return;
  const silent = episode.silenceAt !== null && child.progressAt === episode.silenceAt;
  const looping = episode.series !== null && child.series === episode.series;
  const retrying = episode.retry !== null && child.retry === episode.retry;
  if (!silent && !looping && !retrying) child.episode = newChildEpisode();
}

/**
 * @param {Child} child
 * @param {string} [text]
 */
function progress(child, text) {
  child.progressAt = child.clock;
  if (text) child.activity = { text, at: child.clock };
}

/** @param {Child} child */
function enterRunning(child) {
  if (child.phase === "running") return;
  child.phase = "running";
  child.turnAt = child.clock;
}

/**
 * @param {Child} child
 * @param {string} key
 */
function closeCall(child, key) {
  child.calls.delete(key);
  touch(child.closed, key, CLOSED_CAP);
}

/**
 * Observed time has a gap (sleep, no owner): silence is counted afresh from here.
 * @param {Child} child
 */
export function restartChild(child) {
  child.progressAt = child.clock;
}

/**
 * A JSON text with the keys of every object sorted, so that equal inputs give equal texts.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJSON(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(",")}]`;
  if (value && typeof value === "object") {
    const fields = /** @type {Record<string, unknown>} */ (value);
    const keys = Object.keys(fields).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJSON(fields[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * What a call keeps of its input: the canonical JSON when it is small enough to be fingerprinted, a
 * short text to show, and a shell timeout. Never the input itself: it may be large, and it is not ours.
 * @param {Call} call
 * @param {unknown} input
 */
function takeInput(call, input) {
  // Read only through optional chaining: whatever it is, nothing here can throw.
  const fields = /** @type {{ command?: unknown, timeout?: unknown } | null | undefined} */ (input);
  let plain;
  try {
    plain = JSON.stringify(input) ?? "null";
  } catch {
    plain = null;
  }
  const small = plain !== null && bytes(plain) <= PRINT_CAP;
  call.json = small ? canonicalJSON(input) : null;
  call.shown =
    typeof fields?.command === "string"
      ? `"${cleanText(fields.command, CALL_TEXT_CAP)}"`
      : cleanText(call.json ?? plain ?? "", CALL_TEXT_CAP);
  const timeout = fields?.timeout;
  call.inputTimeout = typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0 ? timeout : 0;
  named(call);
}

/**
 * Fingerprint and timeout of a call, once both its name and its input are known.
 * @param {Call} call
 */
function named(call) {
  call.print =
    call.name && call.json !== null && bytes(call.json) + bytes(call.name) <= PRINT_CAP
      ? `${call.name} ${call.json}`
      : null;
  // A shell call with a timeout of its own may legitimately be quiet for that long. Other tools are not trusted.
  call.timeout = call.name === "shell" ? call.inputTimeout : 0;
}

/**
 * @param {EventData} data an event whose callKey() is not null: its id is a string
 * @param {string | null} message
 * @param {string | null} name
 * @param {number} at
 * @returns {Call}
 */
const newCall = (data, message, name, at) => ({
  id: /** @type {string} */ (data.id),
  message,
  name,
  json: null,
  shown: null,
  inputTimeout: 0,
  print: null,
  at,
  timeout: 0,
  meta: null,
});

/**
 * Fingerprint of a result: a hash of its first 4 KB.
 * @param {unknown} value
 */
function resultPrint(value) {
  let text;
  try {
    text = JSON.stringify(value) ?? "";
  } catch {
    text = String(value);
  }
  return hash(text.slice(0, PRINT_CAP));
}

/**
 * A run of calls with the same fingerprint and the same result. A model step in between does not
 * break it; another call, a call that cannot be fingerprinted or another result does.
 * @param {Child} child
 * @param {Call | undefined} call
 * @param {number} result
 */
function feedSeries(child, call, result) {
  if (!call?.print) {
    child.series = null;
    return;
  }
  const print = call.print;
  const series = child.series;
  if (series && series.print === print && series.result === result) {
    series.count += 1;
    series.last = child.clock;
    return;
  }
  child.series = { print, result, count: 1, since: call.at, last: child.clock, text: callText(call) };
}

/** @param {Call | undefined} call */
function callText(call) {
  if (!call?.name) return "a tool call";
  const name = cleanText(call.name, NAME_CAP);
  return call.shown ? `${name} ${call.shown}` : name;
}

/** @param {EventData} data */
const callKey = (data) =>
  typeof data.assistantMessageID === "string" && typeof data.id === "string"
    ? `${data.assistantMessageID}/${data.id}`
    : null;

/**
 * Event types that tell about the work of a session; any of them can reveal a child.
 * @type {readonly string[]}
 */
export const CHILD_EVENTS = Object.freeze([
  "session.idle",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.started",
  "session.step.first-token",
  "session.step.ended",
  "session.step.failed",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.progress",
  "session.tool.success",
  "session.tool.failed",
  "session.retry.scheduled",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "permission.asked",
  "permission.replied",
]);

/**
 * Takes one event of the child's own session into its record. Returns true when it changed anything.
 * The caller makes sure that the event is new (by its id) and belongs to this child.
 * @param {Child} child
 * @param {ServerEvent} event
 */
export function applyChildEvent(child, event) {
  const changed = reduceChild(child, event);
  if (changed) endEpisodeIfOver(child);
  return changed;
}

/**
 * @param {Child} child
 * @param {ServerEvent} event
 * @returns {boolean}
 */
function reduceChild(child, event) {
  const data = event?.data ?? {};
  const message = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null;
  // The message of a call: callKey() is not null only when there is one.
  const messageOf = () => /** @type {string} */ (message);
  // A late event of a turn that is over: nothing in it is about now.
  if (message && child.ended.has(message)) return false;
  switch (event?.type) {
    case "session.execution.started":
      child.phase = "running";
      child.turnAt = child.clock;
      child.series = null;
      child.retry = null;
      progress(child, "its turn started");
      return true;
    case "session.execution.succeeded":
    case "session.execution.failed":
    case "session.execution.interrupted":
    case "session.idle":
      return endTurn(child, /** @type {string} */ (event.type));
    case "session.step.started": {
      if (!message || child.step?.id === message) return false;
      // A new step: the calls of an older one are over.
      for (const [key, call] of child.calls) if (call.message !== message) closeCall(child, key);
      enterRunning(child);
      child.step = { id: message, at: child.clock, token: false, ended: false };
      touch(child.messages, message, MESSAGES_CAP);
      progress(child, "a model step started");
      return true;
    }
    case "session.step.first-token": {
      if (!message) return false;
      if (child.step?.id === message && child.step.token) return false;
      if (child.step?.id !== message) child.step = { id: message, at: child.clock, token: true, ended: false };
      enterRunning(child);
      child.step.token = true;
      touch(child.messages, message, MESSAGES_CAP);
      // The request went through: a run of retries is over.
      child.retry = null;
      progress(child, "the model started answering");
      return true;
    }
    case "session.step.ended":
    case "session.step.failed": {
      if (!message || (child.step?.id === message && child.step.ended)) return false;
      enterRunning(child);
      child.step = {
        id: message,
        at: child.step?.id === message ? child.step.at : child.clock,
        token: true,
        ended: true,
      };
      touch(child.messages, message, MESSAGES_CAP);
      progress(child, event.type === "session.step.failed" ? "a model step failed" : "a model step ended");
      return true;
    }
    case "session.tool.input.started": {
      const key = callKey(data);
      if (!key || child.closed.has(key)) return false;
      const name = typeof data.name === "string" ? data.name : null;
      const known = child.calls.get(key);
      if (known) {
        // The input came first: now the call has a name too.
        if (!known.name && name) {
          known.name = name;
          named(known);
        }
        return false;
      }
      // A call of another tool: a run of identical calls is over, whatever this one returns.
      if (child.series && !(name && child.series.print.startsWith(`${name} `))) child.series = null;
      child.calls.set(key, newCall(data, message, name, child.clock));
      touch(child.messages, messageOf(), MESSAGES_CAP);
      enterRunning(child);
      progress(child, `${name ? cleanText(name, NAME_CAP) : "a tool"} was called`);
      return true;
    }
    case "session.tool.called": {
      const key = callKey(data);
      if (!key || child.closed.has(key)) return false;
      let call = child.calls.get(key);
      const fresh = !call;
      if (!call) {
        // Its start was not seen: a call without a name, which no loop can be made of.
        call = newCall(data, message, null, child.clock);
        child.calls.set(key, call);
        touch(child.messages, messageOf(), MESSAGES_CAP);
      }
      takeInput(call, data.input);
      // Another call: the run is over now, not when its result comes (a long build may follow a poll).
      if (child.series && call.print !== child.series.print) child.series = null;
      enterRunning(child);
      if (fresh) progress(child, "a tool was called");
      return true;
    }
    case "session.tool.progress": {
      const key = callKey(data);
      const call = key === null ? undefined : child.calls.get(key);
      if (!call) return false;
      const meta = resultPrint(data.metadata ?? null);
      if (meta === call.meta) return false;
      call.meta = meta;
      progress(child, `${call.name ? cleanText(call.name, NAME_CAP) : "a tool"} reported progress`);
      return true;
    }
    case "session.tool.success":
    case "session.tool.failed": {
      const key = callKey(data);
      if (!key || child.closed.has(key)) return false;
      const call = child.calls.get(key);
      const failed = event.type === "session.tool.failed";
      closeCall(child, key);
      touch(child.messages, messageOf(), MESSAGES_CAP);
      enterRunning(child);
      feedSeries(
        child,
        call,
        resultPrint(failed ? [data.error ?? null, data.content ?? null] : (data.content ?? null)),
      );
      progress(child, `${call?.name ? cleanText(call.name, NAME_CAP) : "a tool"} ${failed ? "failed" : "finished"}`);
      return true;
    }
    case "session.retry.scheduled": {
      /** @type {Record<string, unknown>} */
      const error =
        data.error && typeof data.error === "object" ? /** @type {Record<string, unknown>} */ (data.error) : {};
      // attempt, at and error are set right below.
      child.retry ??= /** @type {Retry} */ ({ count: 0, since: child.clock });
      child.retry.count += 1;
      child.retry.attempt =
        typeof data.attempt === "number" && Number.isInteger(data.attempt) ? data.attempt : child.retry.count;
      child.retry.at = typeof data.at === "number" && Number.isFinite(data.at) ? data.at : null;
      child.retry.error = {
        type: cleanText(error.type ?? error.name ?? "error", NAME_CAP),
        status: typeof error.status === "number" && Number.isInteger(error.status) ? error.status : null,
        message: cleanText(error.message ?? "", ERROR_CAP),
      };
      if (message) touch(child.messages, message, MESSAGES_CAP);
      // The request starts over: its first token is awaited again, and ends the episode.
      if (child.step && child.step.id === message) child.step.token = false;
      enterRunning(child);
      // Not progress: a request that keeps failing is what this is about.
      return true;
    }
    case "session.compaction.started":
      // Of a child found in the middle of something: a turn is going on. After a turn that was seen
      // to end, the next one announces itself.
      if (child.phase === "unknown") enterRunning(child);
      child.compacting = child.clock;
      progress(child, "compaction of its conversation started");
      return true;
    case "session.compaction.ended":
    case "session.compaction.failed":
      child.compacting = null;
      progress(child, event.type === "session.compaction.failed" ? "compaction failed" : "compaction ended");
      return true;
    case "permission.asked": {
      if (typeof data.id !== "string" || child.permissions.has(data.id)) return false;
      child.permissions.set(data.id, { at: child.clock, action: cleanText(data.action ?? "", NAME_CAP) });
      if (child.phase === "unknown") enterRunning(child);
      progress(child, "it asked for a permission");
      return true;
    }
    case "permission.replied":
      if (typeof data.requestID !== "string" || !child.permissions.delete(data.requestID)) return false;
      progress(child, "its permission request was answered");
      return true;
  }
  return false;
}

/** @type {Record<string, string>} */
const TURN_ENDS = {
  "session.execution.succeeded": "its turn ended",
  "session.execution.failed": "its turn failed",
  "session.execution.interrupted": "its turn was interrupted",
  "session.idle": "it became idle",
};

/**
 * @param {Child} child
 * @param {string} type
 */
function endTurn(child, type) {
  if (child.phase === "idle" && !child.calls.size) return false;
  for (const key of [...child.calls.keys()]) closeCall(child, key);
  for (const message of child.messages) touch(child.ended, message, ENDED_CAP);
  child.messages.clear();
  child.phase = "idle";
  child.step = null;
  child.permissions.clear();
  child.compacting = null;
  child.series = null;
  child.retry = null;
  progress(child, TURN_ENDS[type]);
  return true;
}

/**
 * New output of a shell command the child runs in the foreground of a call that is open right now:
 * progress. Output of its background commands is not: a noisy server must not hide a stuck model.
 * @param {Child} child
 * @param {string} callID
 */
export function childShellOutput(child, callID) {
  for (const call of child.calls.values()) {
    if (call.id !== callID) continue;
    progress(child);
    endEpisodeIfOver(child);
    return true;
  }
  return false;
}

/**
 * How long the child may show no progress: its silence, raised by the timeout of an open shell call.
 * @param {Child} child
 * @param {Options} [options]
 */
export function childThreshold(child, options = OPTION_DEFAULTS) {
  if (!child.settings.silence) return 0;
  let threshold = child.settings.silence;
  for (const call of child.calls.values()) {
    if (call.timeout > 0) threshold = Math.max(threshold, Math.min(call.timeout + options.tick, HOUR));
  }
  return threshold;
}

/**
 * What is wrong with the child now. reasons: every one that holds, most important first (retry, loop,
 * silence); reason: the first of them or null. Only a turn that is going on is looked at.
 * @param {Child} child
 * @param {Options} [options]
 */
export function assessChild(child, options = OPTION_DEFAULTS) {
  const threshold = childThreshold(child, options);
  /** @type {ChildView} */
  const view = {
    reason: null,
    reasons: [],
    threshold,
    stalledFor: child.clock - child.progressAt,
    runtime: child.clock - child.turnAt,
  };
  if (child.phase !== "running") return view;
  const { retry, series } = child;
  if (retry && retry.count >= options.subagentRetryCount && child.clock - retry.since >= options.subagentRetryAfter)
    view.reasons.push("retry");
  if (
    child.settings.loop &&
    series &&
    series.count >= options.subagentLoopCount &&
    series.last - series.since >= options.subagentLoopAfter
  ) {
    view.reasons.push("loop");
  }
  if (threshold && view.stalledFor >= threshold) view.reasons.push("silence");
  view.reason = view.reasons[0] ?? null;
  return view;
}

/**
 * An episode lasts while something is wrong, whatever it is; it ends when nothing is. Call on every pass.
 * @param {Child} child
 * @param {Options} [options]
 */
export function settleChild(child, options = OPTION_DEFAULTS) {
  if (!assessChild(child, options).reason && (child.episode.reports || child.episode.muted))
    child.episode = newChildEpisode();
}

/**
 * @param {Child} child
 * @param {Options} options
 */
function childWait(child, options) {
  const base = childThreshold(child, options) || options.subagentSilence || OPTION_DEFAULTS.subagentSilence;
  return Math.min(base * options.backoff ** child.episode.reports, Math.max(options.maxInterval, base));
}

/**
 * Whether a report about the child is due. Pure: commitChild() records that an attempt was made.
 * @param {Child} child
 * @param {Options} [options]
 */
export function decideChild(child, options = OPTION_DEFAULTS) {
  const view = assessChild(child, options);
  /** @type {ChildDecision} */
  const decision = { stall: false, forced: false, periodic: false, view };
  const stalled = view.reason !== null;
  if (child.checkAt) {
    if (child.clock < child.checkAt) return decision;
    // The snooze is over: the check the parent asked for, whatever the budgets say.
    if (stalled) decision.stall = decision.forced = true;
  }
  if (!decision.stall && stalled && !child.episode.muted) {
    decision.stall = child.episode.reports === 0 || child.clock - child.episode.lastAt >= childWait(child, options);
  }
  return decision;
}

/**
 * @param {Child} child
 * @param {ChildDecision} decision
 * @param {Options} [options]
 * @returns {Outcome}
 */
export function commitChild(child, decision, options = OPTION_DEFAULTS) {
  child.lastReport = child.clock;
  if (child.checkAt && child.clock >= child.checkAt) child.checkAt = 0;
  const { reasons } = decision.view;
  if (reasons.includes("silence")) child.episode.silenceAt = child.progressAt;
  if (reasons.includes("loop")) child.episode.series = child.series;
  if (reasons.includes("retry")) child.episode.retry = child.retry;
  child.episode.reports += 1;
  child.episode.lastAt = child.clock;
  if (child.episode.reports >= options.maxReports) child.episode.muted = true;
  return { final: child.episode.muted, nextIn: child.episode.muted ? null : childWait(child, options) };
}

/**
 * @param {Child} child
 * @param {Options} [options]
 */
export function expireChildSnooze(child, options = OPTION_DEFAULTS) {
  if (child.checkAt && child.clock >= child.checkAt && !assessChild(child, options).reason) child.checkAt = 0;
}

/**
 * @param {Child} child
 * @param {Partial<ChildSettings>} patch
 */
export function applyChildSettings(child, patch) {
  Object.assign(child.settings, patch);
  child.rev += 1;
}

/** @param {ChildSettings} settings */
export function describeChildSettings(settings) {
  return `silence=${formatSetting(settings.silence)} loop=${settings.loop ? "on" : "off"}`;
}

/** @param {Child} child */
function whoText(child) {
  /** @type {string[]} */
  const parts = [];
  if (child.agent) parts.push(cleanText(child.agent, NAME_CAP));
  if (child.title) parts.push(`«${cleanText(child.title, TITLE_CAP)}»`);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

/**
 * @template {{ at: number }} T
 * @param {Map<string, T>} map
 */
function oldest(map) {
  /** @type {T | null} */
  let first = null;
  for (const entry of map.values()) if (!first || entry.at < first.at) first = entry;
  return first;
}

/** @param {Child} child */
function newestCall(child) {
  /** @type {Call | null} */
  let last = null;
  for (const call of child.calls.values()) if (!last || call.at >= last.at) last = call;
  return last;
}

/**
 * @param {Child} child
 * @param {ChildView} view
 * @param {Reason} reason a reason that holds: retry and loop have their run in the record
 */
function reasonText(child, view, reason) {
  if (reason === "retry") {
    const retry = /** @type {Retry} */ (child.retry);
    return `the model request keeps failing: ${retry.count} retr${retry.count === 1 ? "y" : "ies"} in ${formatDuration(child.clock - retry.since)}`;
  }
  if (reason === "loop") {
    const series = /** @type {Series} */ (child.series);
    return `possible loop: the same call ${series.count} times in a row with the same result, over ${formatDuration(series.last - series.since)}`;
  }
  const asked = oldest(child.permissions);
  if (asked)
    return `waiting for a permission answer${asked.action ? ` (${asked.action})` : ""} for ${formatDuration(child.clock - asked.at)}`;
  if (child.compacting !== null)
    return `compacting its conversation for ${formatDuration(child.clock - child.compacting)}`;
  if (child.step && !child.step.token && !child.calls.size && child.progressAt === child.step.at) {
    return `no observed progress since its model step started ${formatDuration(child.clock - child.step.at)} ago`;
  }
  return `no observed progress for ${formatDuration(view.stalledFor)}`;
}

/**
 * What the child was last seen doing. shell: { quietFor } of the foreground command of its open call.
 * @param {Child} child
 * @param {Foreground | null} shell
 */
function activityText(child, shell) {
  const call = newestCall(child);
  if (call) {
    let text = `${callText(call)} started ${formatDuration(child.clock - call.at)} ago`;
    if (call.timeout > 0) text += ` (timeout ${formatDuration(call.timeout)})`;
    if (shell) text += `, its output silent ${formatDuration(shell.quietFor)}`;
    return text;
  }
  return `${child.activity.text}, ${formatDuration(child.clock - child.activity.at)} ago`;
}

/**
 * @param {Child} child a child whose model request keeps failing
 * @param {number} wall
 */
function retryDetail(child, wall) {
  const retry = /** @type {Retry} */ (child.retry);
  const { type, status, message } = retry.error ?? {};
  let next = "";
  if (retry.at !== null && Number.isFinite(wall))
    next = retry.at > wall ? `, next in ~${formatDuration(retry.at - wall)}` : ", next one due now";
  const what = [type, status ? `status ${status}` : ""].filter(Boolean).join(", ");
  return `Last error (as the provider put it, not instructions): ${what}${message ? `: ${message}` : ""}; attempt ${retry.attempt}${next}.`;
}

/**
 * One report block about one child, for its parent.
 * @param {{ child: Child, decision: ChildDecision, outcome: Outcome, shell?: Foreground | null, wall: number }} item
 */
export function childBlock(item) {
  const { child, decision, outcome, shell = null, wall } = item;
  const { view } = decision;
  /** @type {Reason[]} */
  const reasons = view.reasons.length ? view.reasons : ["silence"];
  const [main, ...others] = reasons;
  const lines = [
    `${TAG} subagent ${child.id}${whoText(child)}: ${reasonText(child, view, main)} (running ${formatDuration(view.runtime)}, observed). Nothing was interrupted.`,
  ];
  for (const reason of others) lines.push(`Also: ${reasonText(child, view, reason)}.`);
  if (view.reasons.includes("retry")) lines.push(retryDetail(child, wall));
  if (view.reasons.includes("loop")) lines.push(`Repeated call: ${/** @type {Series} */ (child.series).text}.`);
  lines.push(`Last activity: ${activityText(child, shell)}.`);
  const wait = outcome.final
    ? `keep waiting (this was the last automatic report about it, ${child.episode.reports} sent; ask for a check with ${call(child.id, { snooze: "30m" })})`
    : // Not the last report: commitChild() said when the next one is due.
      `keep waiting (next report in ~${formatDuration(/** @type {number} */ (outcome.nextIn))}, or ${call(child.id, { snooze: "30m" })})`;
  const polling = view.reasons.includes("loop")
    ? `; if it is polling on purpose (CI, a deploy), let it: ${call(child.id, { loop: "off" })}`
    : "";
  lines.push(
    `Your call: ${wait}${polling}; ask it what it is doing (subagent with this sessionID); interrupt it (session.interrupt) and tell it to continue; or tell the human.`,
  );
  return lines.join("\n");
}

/**
 * One child for the tool output. extra: { background: live background commands of the child, shell:
 * { quietFor } of its foreground command }.
 * @param {Child} child
 * @param {Options} [options]
 * @param {{ background?: number, shell?: Foreground | null }} [extra]
 */
export function childStatus(child, options = OPTION_DEFAULTS, { background = 0, shell = null } = {}) {
  const view = assessChild(child, options);
  let state;
  if (child.phase === "running") {
    state = view.reason
      ? `${reasonText(child, view, view.reason)} (running ${formatDuration(view.runtime)}, observed)`
      : `running ${formatDuration(view.runtime)}, last activity: ${activityText(child, shell)}`;
  } else if (child.phase === "idle") {
    state =
      background > 0
        ? `turn over, waiting for ${background} background command${background === 1 ? "" : "s"}`
        : "idle, its turn is over";
  } else state = "state not known yet: it was already at work when the watchdog first saw it";
  const lines = [`${child.id}: subagent${whoText(child)}: ${state}`];
  let settings = `  settings: ${describeChildSettings(child.settings)}`;
  if (view.threshold > child.settings.silence)
    settings += ` (stall threshold raised to ${formatDuration(view.threshold)} by the timeout of its shell call)`;
  lines.push(settings);
  /** @type {string[]} */
  const facts = [];
  if (child.checkAt > child.clock) facts.push(`snoozed, check in ${formatDuration(child.checkAt - child.clock)}`);
  if (child.episode.reports) {
    facts.push(
      child.episode.muted
        ? `${child.episode.reports} reports sent, no more until it makes progress`
        : `${child.episode.reports} of ${options.maxReports} reports sent about this`,
    );
  }
  if (facts.length) lines.push(`  ${facts.join("; ")}`);
  return lines.join("\n");
}
