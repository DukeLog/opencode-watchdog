// @ts-check
// Registry, tick and delivery.
//
// One state object is shared by every instance of the plugin inside a server process (one instance per
// location, a new one on every reload). It holds plain data only. Everything that touches the outside
// world goes through `io`, so the whole thing can be driven by tests.

import {
  DAY,
  KILL_SETTINGS,
  killArmed,
  parseDirective,
  parseDuration,
  parseSettings,
  resolveSettings,
} from "./settings.js";
import { budgetFooter, layoutMessage, splitLines } from "./text.js";
import { CLAIM_ENV, LEGACY_CLAIM_ENV, addTag, splitTag, stripTags, wantsTag } from "./guard.js";
import {
  absorb,
  applySettings,
  commit,
  createRecord,
  decide,
  expireSnooze,
  killNotice,
  killOffNotice,
  killReason,
  killRefusedNotice,
  progressAt,
  reportBlock,
  reportMark,
  setObserve,
  statusBlock,
  stillRunningNotice,
  tailLines,
  taint,
  takeBack,
} from "./core.js";
import {
  CHILD_EVENTS,
  applyChildEvent,
  applyChildSettings,
  childBlock,
  childSettings,
  childShellOutput,
  childStatus,
  commitChild,
  createChild,
  decideChild,
  expireChildSnooze,
  parseChildSettings,
  restartChild,
  settleChild,
} from "./subagent.js";

/** @typedef {import("./io.js").IO} IO */
/** @typedef {import("./settings.js").Settings} Settings */
/** @typedef {import("./settings.js").Options} Options */
/** @typedef {import("./core.js").CommandRecord} CommandRecord */
/** @typedef {import("./core.js").RawCommand} RawCommand */
/** @typedef {import("./core.js").Decision} Decision */
/** @typedef {import("./subagent.js").Child} Child */
/** @typedef {import("./subagent.js").RawChild} RawChild */
/** @typedef {import("./subagent.js").ChildPhase} ChildPhase */
/** @typedef {import("./subagent.js").ChildDecision} ChildDecision */
/** @typedef {import("./subagent.js").ServerEvent} ServerEvent */
/** @typedef {import("./subagent.js").EventData} EventData */
/** @typedef {import("./subagent.js").Foreground} Foreground */

/** @typedef {import("./subagent.js").EventLocation} EventLocation */

/**
 * A session as the API of the server shows it, as far as it is read. From outside: every field is
 * checked where it is used.
 * @typedef {object} SessionInfo
 * @property {unknown} [parentID]
 * @property {unknown} [agent]
 * @property {unknown} [title]
 * @property {{ directory?: unknown } | null} [location]
 * @property {{ busy?: unknown, idle?: unknown, archived?: unknown } | null} [time]
 */

/**
 * The part of the plugin context this module uses: the sessions of the server.
 * @typedef {object} Context
 * @property {object} session
 * @property {(input: { sessionID: string }) => Promise<SessionInfo | null | undefined>} session.get
 * @property {() => Promise<unknown>} [session.active] subagents at work, where the server can list them
 * @property {(input: { sessionID: string, text: string, delivery: "queue", resume: boolean }) => Promise<unknown>} session.synthetic
 */

/**
 * One instance of the plugin: one per location, a new one on every reload. io: its own log; without
 * one, the io of the call is used.
 * @typedef {object} Instance
 * @property {Context} ctx
 * @property {IO} [io]
 * @property {Options} options
 * @property {Settings} settings
 * @property {string | undefined} dir
 * @property {string | null} workspace
 * @property {string | null} claims where the guards of its commands make their claims; null: no kill limits
 * @property {boolean} disposed
 */

/** @typedef {{ dir: string | undefined, workspace?: string | null }} Location of an instance or a record */

/**
 * A subagent as the registry keeps it. from: the options its settings were taken from; tuned:
 * settings given through the tool; seq: counts the events taken in.
 * @typedef {Child & { from: Options | null, tuned: Set<string>, seenAt: number, missing: number, paused: boolean, seq: number }} WatchedChild
 */

/** @typedef {{ text: string, at: number, dir: string, workspace: string | null }} Notice what happened to a kill limit */

/**
 * @typedef {object} Book what a session was sent
 * @property {number[]} wakes when stall reports went out, for the budget of a day
 * @property {number} sentWall
 * @property {number | null} sentObs
 * @property {number} missing answers in a row that the session is not found
 */

/**
 * @typedef {object} Lookup is this session a subagent? Being asked.
 * @property {ServerEvent[]} events its events meanwhile, in order
 * @property {ChildPhase} phase
 * @property {Instance | null} inst the instance that asked, if any
 * @property {boolean} started
 */

/** @typedef {{ inst: Instance | null, started: boolean }} Locating where is this parent? Being asked. */

/**
 * The state shared by every instance in a server process. Times are observed milliseconds (obs) or
 * those of io.mono(), as named.
 * @typedef {object} State
 * @property {Map<string, WatchedChild>} children
 * @property {Map<string, Lookup>} lookups
 * @property {Map<string, Locating>} locating
 * @property {Map<string, { tries: number, at: number }>} parentRetry
 * @property {Set<string>} lookupQueue
 * @property {number} lookupsRunning
 * @property {Map<string, { dir: string, workspace: string | null, at: number | null }>} whereabouts
 * @property {Map<string, number>} lookupFailed
 * @property {Set<string>} notChildren
 * @property {Set<string>} childOff
 * @property {Set<string>} seen
 * @property {Map<string, CommandRecord>} shells
 * @property {Map<string, { raw: RawCommand, at: number }>} pending
 * @property {Map<string, number>} done
 * @property {string | null} space
 * @property {Map<string, { at: number, claim: string }>} issued
 * @property {Map<string, number>} obsolete
 * @property {Map<string, Promise<void>>} ops
 * @property {Set<string>} unsettled
 * @property {Map<string, Notice[]>} notices
 * @property {Map<string, Book>} sessions
 * @property {Set<Instance>} instances
 * @property {{ waiting: boolean, warned: boolean }} legacy
 * @property {number} obs
 * @property {number | null} lastTick
 * @property {{ since: number } | null} lock
 */

/**
 * One pass of the tick. held: whether the pass still holds its lease; delta: observed time since the
 * last pass; gap: the time since then is not counted.
 * @typedef {{ state: State, io: IO, inst: Instance, held: () => boolean, delta: number, gap: boolean }} Run
 */

/** @typedef {{ message?: unknown, code?: unknown, name?: unknown, status?: unknown, _tag?: unknown, stack?: unknown }} ErrorLike */

// Bump the number when the shape of the state changes: a reloaded plugin must not inherit a state
// it does not understand. The key it had goes to OLDER_VERSIONS.
const KEY = Symbol.for("opencode-watchdog/state-2");

const MAX_READ = 256 * 1024;
const MAX_LINE = 64 * 1024;
const TAIL_READ = 8 * 1024;
const API_TIMEOUT = 10_000;
const TOMBSTONE_TTL = 10 * 60_000;
const PENDING_TTL = 60 * 60_000;
const PENDING_CAP = 500;
const NOTICE_TTL = 60 * 60_000;
const STALE_EVENT = 5 * 60_000;
const ISSUED_TTL = 10 * 60_000;
const ISSUED_CAP = 1000;
const CLAIM_TRIES = 2;
const CLAIM_LINGER = 60_000;
const STOP_PATIENCE = 30_000;
const DEFAULT_TICK = 30_000;
const SEEN_CAP = 4000;
const NOT_CHILD_CAP = 2000;
const LOOKUP_EVENTS_CAP = 100;
const LOOKUP_RETRY = 60_000;
const LOOKUP_CAP = 200; // sessions being looked up or waiting for it
const LOOKUP_CONCURRENCY = 4;
const LOCATE_FIRST = 30_000;
const LOCATE_MAX = 5 * 60_000;
const WHEREABOUTS_CAP = 2000;
const CHILD_IDLE_TTL = 6 * 60 * 60_000;
const CHILDREN_CAP = 1000;

/** @returns {State} */
export function createState() {
  return {
    children: new Map(), // sessionID -> record of a watched subagent
    lookups: new Map(), // sessionID -> { events, phase, inst, started }: is this session a subagent? Being asked.
    locating: new Map(), // parentID -> { inst, started }: where is this parent? Being asked.
    parentRetry: new Map(), // parentID -> { tries, at }: a parent that could not be asked, when to ask again
    lookupQueue: new Set(), // "s:<sessionID>" and "p:<parentID>": lookups waiting for a free slot, in order
    lookupsRunning: 0,
    whereabouts: new Map(), // sessionID -> { dir, workspace }: where its own events and moves say it is (LRU)
    lookupFailed: new Map(), // sessionID -> mono: a lookup that failed, not tried again for a while
    notChildren: new Set(), // sessions that are no subagent to watch (LRU)
    childOff: new Set(), // subagents their parent stopped watching, until the server restarts
    seen: new Set(), // ids of session events already taken in, whichever instance got them first (LRU)
    shells: new Map(), // id -> record of a watched command
    pending: new Map(), // id -> { raw, at }: commands of a location without a live instance
    done: new Map(), // id -> obs: commands that are over, so a late event cannot revive them
    space: null, // name of this server's own part of the claims directory
    issued: new Map(), // tag -> { at, claim }: ids of guards given to commands that are being launched
    obsolete: new Map(), // claim -> obs: claims that are of no use any more and will be removed
    ops: new Map(), // claim -> promise: the last operation on the files of a claim, one at a time
    unsettled: new Set(), // claims whose stop file could not be made to say what the record says
    notices: new Map(), // sessionID -> [{ text, at, dir, workspace }]: what happened to kill limits
    sessions: new Map(), // sessionID -> { wakes, sentWall, sentObs, missing }
    instances: new Set(),
    legacy: { waiting: false, warned: false }, // see waiting()
    obs: 0, // observed milliseconds, gaps excluded
    lastTick: null,
    lock: null,
  };
}

/** @returns {State} */
export function sharedState() {
  const scope = /** @type {Record<symbol, State | undefined>} */ (/** @type {unknown} */ (globalThis));
  return (scope[KEY] ??= createState());
}

// ---------------------------------------------------------------------------------------------
// An older version in the same process
//
// A server that takes the update without a restart may have an older version loaded beside this one
// for a while, or for good if the old entry stays in opencode.json. An older version with a state of
// another key does not share this one: both would watch the same commands and report them twice. So
// while an instance of any older version is alive, this version watches nothing: events, ticks and the
// launch hook are ignored. It looks again on every event and tick, and takes over as soon as the old
// one is gone. Commands started before that are not seen, as after a restart.

/**
 * @typedef {object} OlderVersion
 * @property {symbol} key where its state is
 * @property {string} name
 * @property {string} warning said once, in the server log, while this version waits for it
 * @property {string} tool what the tool answers meanwhile
 */

/**
 * Every older version, oldest first. A version that changes the key of the state adds its old one.
 * @type {readonly OlderVersion[]}
 */
export const OLDER_VERSIONS = Object.freeze([
  Object.freeze({
    key: Symbol.for("opencode-shell-watchdog/state-8"),
    name: "opencode-shell-watchdog 0.1.x",
    warning:
      "[watchdog] opencode-shell-watchdog 0.1.x is loaded in this server too; opencode-watchdog waits until it is gone and watches nothing meanwhile. Replace the old entry in opencode.json with the new one (do not add a second) and restart OpenCode.",
    tool: "Nothing is watched by this version yet: an older one, opencode-shell-watchdog 0.1.x, is still loaded in this server and watches the commands itself. Ask the human to replace its entry in opencode.json with opencode-watchdog and to restart OpenCode.",
  }),
  Object.freeze({
    key: Symbol.for("opencode-watchdog/state-1"),
    name: "opencode-watchdog 0.2.x",
    warning:
      "[watchdog] opencode-watchdog 0.2.x is loaded in this server too; this version waits until it is gone and watches nothing meanwhile. Keep one entry of the watchdog in opencode.json and restart OpenCode.",
    tool: "Nothing is watched by this version yet: an older one, opencode-watchdog 0.2.x, is still loaded in this server and watches the commands itself. It goes when OpenCode restarts: ask the human to restart it.",
  }),
]);

/**
 * The older version with an instance alive in this process, or null. Its state is not ours: anything
 * may be found there.
 * @param {object} [scope]
 * @returns {OlderVersion | null}
 */
export function olderAlive(scope = globalThis) {
  for (const older of OLDER_VERSIONS) {
    try {
      const states = /** @type {Record<symbol, { instances?: unknown } | null | undefined>} */ (scope);
      const instances = /** @type {Iterable<{ disposed?: unknown } | null> | null | undefined} */ (
        states[older.key]?.instances
      );
      if (!instances || typeof instances[Symbol.iterator] !== "function") continue;
      for (const inst of instances) if (inst && !inst.disposed) return older;
    } catch {
      // A state this version does not understand is not taken for a live instance.
    }
  }
  return null;
}

/**
 * The older version this one has to stay out of the way of right now, or null. Says so once, in the
 * log too.
 * @param {State} state
 * @param {IO} io
 */
export function waiting(state, io) {
  const older = olderAlive();
  if (older && !state.legacy.warned) {
    state.legacy.warned = true;
    io.warn?.(older.warning);
    io.log({ kind: "legacy-waiting", version: older.name });
  }
  if (!older && state.legacy.waiting) io.log({ kind: "legacy-gone" });
  state.legacy.waiting = older !== null;
  return older;
}

// ---------------------------------------------------------------------------------------------
// Instances and ownership

/**
 * @param {Location} a
 * @param {Location} b
 */
const sameLocation = (a, b) => a.dir === b.dir && (a.workspace ?? null) === (b.workspace ?? null);

/**
 * The live instance of the location a record belongs to. Nobody else may act on the record.
 * @param {State} state
 * @param {Location} target
 */
export function ownerOf(state, target) {
  /** @type {Instance | null} */
  let owner = null;
  for (const inst of state.instances) if (!inst.disposed && sameLocation(inst, target)) owner = inst;
  return owner;
}

/**
 * @param {State} state
 * @param {IO} io
 * @param {Instance} inst
 */
export function addInstance(state, io, inst) {
  state.instances.add(inst);
  waiting(state, io);
  for (const [id, entry] of state.pending) {
    if (!sameLocation(inst, entry.raw)) continue;
    state.pending.delete(id);
    if (io.alive(entry.raw.pid)) activate(state, io, inst, entry.raw);
    else onGone(state, id, entry.raw.claim);
  }
}

/**
 * @param {State} state
 * @param {Instance} inst
 */
export function removeInstance(state, inst) {
  inst.disposed = true;
  state.instances.delete(inst);
}

/** @param {State} state */
function tickOf(state) {
  let tick = Infinity;
  for (const inst of state.instances) if (!inst.disposed) tick = Math.min(tick, inst.options.tick);
  return Number.isFinite(tick) ? tick : DEFAULT_TICK;
}

// ---------------------------------------------------------------------------------------------
// Events

/**
 * @param {State} state
 * @param {string} id
 */
/**
 * The first key of a map that is not empty: the oldest one, as a map keeps the order of insertion.
 * @template K
 * @param {Map<K, unknown>} map
 */
const firstKey = (map) => /** @type {K} */ (map.keys().next().value);

/**
 * @param {State} state
 * @param {string} id
 */
const bury = (state, id) => state.done.set(id, state.obs);

// Every instance has its own log file: an entry about a command belongs to the log of its owner,
// whichever instance happened to see the event or run the tick.
/**
 * @param {State} state
 * @param {IO} io
 * @param {Location} target
 * @param {Record<string, unknown>} entry
 */
function log(state, io, target, entry) {
  (ownerOf(state, target)?.io ?? io).log(entry);
}

/**
 * The `create.before` hook: a command launched with a kill limit gets a guard, and the guard gets the
 * path of its claim through the environment of this one launch (see core.js). Whatever came in is
 * cleared first, in the text and in the environment, in this version's form and in that of 0.1.x: an
 * id is never taken from input. While an older version is alive the launch is left to it, untouched.
 * @param {State} state
 * @param {IO} io
 * @param {Instance} inst
 * @param {{ command?: unknown, shell?: unknown, env?: unknown } | null | undefined} event changed in place
 * @param {() => string} newTag
 */
export function beforeCreate(state, io, inst, event, newTag) {
  if (inst.disposed || typeof event?.command !== "string" || waiting(state, io)) return;
  const env = event.env && typeof event.env === "object" ? /** @type {Record<string, unknown>} */ (event.env) : null;
  if (env) {
    delete env[CLAIM_ENV];
    delete env[LEGACY_CLAIM_ENV];
  }
  const command = stripTags(event.command);
  if (command !== event.command) event.command = command;
  if (!inst.claims || !env || !wantsTag(command, event.shell, inst.settings, io.platform)) return;
  const tag = String(newTag()).toLowerCase();
  const claim = `${inst.claims}/${tag}`;
  state.issued.set(tag, { at: state.obs, claim });
  if (state.issued.size > ISSUED_CAP) state.issued.delete(firstKey(state.issued));
  env[CLAIM_ENV] = claim;
  event.command = addTag(command, tag);
}

/**
 * One event of the server. inst: the instance whose stream it came in; every instance receives every
 * event, so what is done here must not depend on which one it is.
 * @param {State} state
 * @param {IO} io
 * @param {ServerEvent | null | undefined} event
 * @param {Instance | null} [inst]
 */
export function handleEvent(state, io, event, inst = null) {
  if (waiting(state, io) || !event) return;
  const data = event?.data ?? {};
  // Every instance gets every event: a session event is taken in once, by its id, before it changes
  // anything (a late copy from another stream must not take a session back to where it was). Shell
  // events are not: a newer instance has to see them again to read a command again (see reread).
  if (typeof event?.type === "string" && SESSION_TYPES.has(event.type) && typeof event.id === "string") {
    if (state.seen.has(event.id)) return;
    remember(state.seen, event.id, SEEN_CAP);
  }
  switch (event?.type) {
    case "shell.created":
      return onCreated(state, io, /** @type {ShellInfo | null | undefined} */ (data.info), event.location);
    case "shell.exited":
    case "shell.deleted":
      return onGone(state, data.id);
    case "session.deleted":
      return forgetSession(state, data.sessionID);
    case "session.created":
      return onSessionCreated(state, io, inst, data, event);
    case "session.moved":
      return onMoved(state, data, event.created);
  }
  if (event && typeof event.type === "string" && CHILD_TYPES.has(event.type)) onChildEvent(state, io, inst, event);
}

// How a record is made from a `shell.created` event. 2: settings and tag are read from the head of the
// command; before that, from its first line alone.
const GENERATION = 2;

/**
 * What a `shell.created` event says of its command. From outside: checked where it is used.
 * @typedef {object} ShellInfo
 * @property {unknown} [id]
 * @property {unknown} [pid]
 * @property {unknown} [command]
 * @property {unknown} [shell]
 * @property {unknown} [file]
 * @property {unknown} [status]
 * @property {{ started?: unknown } | null} [time]
 * @property {{ sessionID?: unknown, callID?: unknown, background?: unknown } | null} [metadata]
 */

/** @param {ShellInfo} info */
const callOf = (info) => (typeof info?.metadata?.callID === "string" ? info.metadata.callID : null);
/** @param {ShellInfo} info */
const backgroundOf = (info) => info?.metadata?.background === true;

/**
 * A command that is known already, and its event once more. Nothing to do, but for one case: while a
 * server takes a plugin update, instances of both versions follow the same events for a while, and
 * an older one may have seen the command first. It read the command its own way, so settings and
 * tag may be wrong. The first newer instance that sees the event reads the command again, as long
 * as nothing has happened to the record.
 *
 * The command stays known whatever the event says by now: this is not a launch being accepted, so
 * its age, its pid and the other commands are not looked at. A tag the older version had confirmed
 * is kept if the text still shows it; it was used up when it was confirmed.
 * @param {State} state
 * @param {IO} io
 * @param {string} id a command in shells or in pending
 * @param {ShellInfo} info
 */
function reread(state, io, id, info) {
  const rec = state.shells.get(id);
  const entry = state.pending.get(id);
  const known = /** @type {RawCommand} */ (rec ?? entry?.raw);
  if ((known.generation ?? 1) >= GENERATION || info.pid !== known.pid) return;
  if (
    rec &&
    !(
      rec.clock === 0 &&
      rec.rev === 0 &&
      rec.lastReport === 0 &&
      rec.episode.reports === 0 &&
      !rec.checkAt &&
      !rec.killed &&
      !rec.bound
    )
  )
    return;
  // A record is made from the settings of its owner: without one it is left as it is.
  const owner = ownerOf(state, known);
  if (rec && !owner) return;

  const split = splitTag(info.command);
  /** @type {{ tag: string, claim: string } | null} */
  let grant = null;
  if (split.tag !== null) {
    const issued = state.issued.get(split.tag);
    if (issued) {
      state.issued.delete(split.tag);
      grant = { tag: split.tag, claim: issued.claim };
    } else if (known.tag === split.tag && known.claim) grant = { tag: known.tag, claim: known.claim };
  }
  // A claim the command is left without is of no use any more: its guard may go.
  if (known.claim && known.claim !== grant?.claim && !state.obsolete.has(known.claim))
    state.obsolete.set(known.claim, state.obs);
  /** @type {RawCommand} */
  const raw = {
    id,
    sessionID: known.sessionID,
    pid: known.pid,
    file: known.file,
    command: stripTags(info.command),
    tag: grant?.tag ?? null,
    claim: grant?.claim ?? null,
    foreignTag: split.tag !== null && !grant,
    shell: String(info.shell ?? known.shell ?? ""),
    dir: known.dir,
    workspace: known.workspace,
    startedWall: known.startedWall,
    callID: known.callID ?? callOf(info),
    background: known.background ?? backgroundOf(info),
    generation: GENERATION,
  };
  state.shells.delete(id);
  if (owner) {
    state.pending.delete(id);
    activate(state, io, owner, raw);
  } else state.pending.set(id, { raw, at: /** @type {{ at: number }} */ (entry).at });
}

/**
 * @param {State} state
 * @param {IO} io
 * @param {ShellInfo | null | undefined} info
 * @param {EventLocation | null | undefined} location
 */
function onCreated(state, io, info, location) {
  const id = info?.id;
  if (typeof id !== "string" || typeof info?.pid !== "number" || !Number.isInteger(info.pid) || info.pid <= 1) return;
  if (state.shells.has(id) || state.pending.has(id)) return reread(state, io, id, info);
  if (state.done.has(id)) return;
  const pid = info.pid;
  const started = Number(info.time?.started);
  // Events may come late and more than once, but a pid has one owner at a time. An event about a
  // start that is known to be older than a watched command of the same pid is about a command that
  // is over; any other event with that pid means the watched one is over.
  if (hasLaterOwner(state, pid, started)) return void bury(state, id);
  release(state, io, pid);

  // Not watched: no session to report to, already over, or an event about a start long ago (a replay,
  // or one held up by a sleeping machine). The id is remembered all the same.
  const sessionID = info.metadata?.sessionID;
  const stale = Number.isFinite(started) && io.wall() - started > STALE_EVENT;
  const running = !info.status || info.status === "running";
  if (
    stale ||
    !running ||
    typeof sessionID !== "string" ||
    typeof info.file !== "string" ||
    typeof location?.directory !== "string"
  ) {
    return void bury(state, id);
  }

  // The id of a guard counts once, and only if this plugin wrote it into this launch.
  const split = splitTag(info.command);
  const issued = split.tag === null ? undefined : state.issued.get(split.tag);
  if (issued) state.issued.delete(/** @type {string} */ (split.tag));
  /** @type {RawCommand} */
  const raw = {
    id,
    sessionID,
    pid,
    file: info.file,
    command: stripTags(info.command),
    tag: issued ? split.tag : null,
    claim: issued ? issued.claim : null,
    foreignTag: split.tag !== null && !issued,
    shell: String(info.shell ?? ""),
    dir: location.directory,
    workspace: workspaceOf(location),
    startedWall: started,
    callID: callOf(info),
    background: backgroundOf(info),
    generation: GENERATION,
  };
  const owner = ownerOf(state, raw);
  if (owner) return activate(state, io, owner, raw);
  state.pending.set(id, { raw, at: state.obs });
  if (state.pending.size > PENDING_CAP) onGone(state, firstKey(state.pending));
}

/**
 * The workspace of a location from outside: null when it names none.
 * @param {EventLocation} at
 */
const workspaceOf = (at) => (typeof at.workspaceID === "string" ? at.workspaceID : null);

/**
 * @param {State} state
 * @param {IO} io
 * @param {Instance} inst
 * @param {RawCommand} raw
 */
function activate(state, io, inst, raw) {
  if (inst.options.ignore.some((pattern) => pattern.test(raw.command))) return onGone(state, raw.id, raw.claim);
  const directive = parseDirective(raw.command, raw.shell);
  if (directive.off) return onGone(state, raw.id, raw.claim);
  const { settings, notes } = resolveSettings(inst.settings, directive);
  if (killArmed(settings) && !raw.tag) {
    for (const key of KILL_SETTINGS) settings[key] = 0;
    let why = "automatic kill needs macOS or Linux and one of sh, bash, zsh, dash, ash";
    if (raw.foreignTag) why = "the id in the command was not issued for this launch";
    else if (!inst.claims) why = "the state directory of the watchdog cannot be used";
    notes.push(`kill limits (${why})`);
  }
  state.shells.set(raw.id, createRecord({ ...raw, directed: directive.found }, settings, notes));
  (inst.io ?? io).log({ kind: "watch", id: raw.id, sessionID: raw.sessionID, pid: raw.pid, settings });
}

/**
 * Is a watched command of this pid known to have started later than `started`?
 * @param {State} state
 * @param {number} pid
 * @param {number} started
 */
function hasLaterOwner(state, pid, started) {
  for (const rec of state.shells.values()) if (rec.pid === pid && started < rec.startedWall) return true;
  for (const { raw } of state.pending.values()) if (raw.pid === pid && started < raw.startedWall) return true;
  return false;
}

/**
 * A new command has this pid. Whatever was watched under the pid before is over, although its exit
 * was never announced: it is forgotten, so that no report is made about a process that is not it.
 * @param {State} state
 * @param {IO} io
 * @param {number} pid
 */
function release(state, io, pid) {
  for (const rec of [...state.shells.values()]) {
    if (rec.pid !== pid) continue;
    log(state, io, rec, { kind: "pid-reused", id: rec.id, pid });
    onGone(state, rec.id);
  }
  for (const { raw } of [...state.pending.values()]) if (raw.pid === pid) onGone(state, raw.id);
}

/**
 * Forgets a command. The claim of its guard, if it had one, is of no use any more.
 * @param {State} state
 * @param {unknown} id
 * @param {string | null} [claim]
 */
function onGone(state, id, claim = null) {
  if (typeof id !== "string") return;
  const known = state.shells.get(id) ?? state.pending.get(id)?.raw;
  for (const obsolete of [claim, known?.claim])
    if (obsolete && !state.obsolete.has(obsolete)) state.obsolete.set(obsolete, state.obs);
  state.shells.delete(id);
  state.pending.delete(id);
  bury(state, id);
}

/**
 * @param {State} state
 * @param {unknown} sessionID
 */
function forgetSession(state, sessionID) {
  if (typeof sessionID !== "string") return;
  for (const [id, rec] of state.shells) if (rec.sessionID === sessionID) onGone(state, id);
  for (const [id, entry] of state.pending) if (entry.raw.sessionID === sessionID) onGone(state, id);
  state.notices.delete(sessionID);
  state.sessions.delete(sessionID);
  forgetChildren(state, sessionID);
}

// ---------------------------------------------------------------------------------------------
// Subagents
//
// A child is found when it is created, or, if that was missed (the plugin was loaded later, the stream
// was down), by the first event of its work: the session is looked up once, and its events wait in
// order until the answer is in. A session without a parent is remembered as such. The record belongs
// to the instance of the parent's location: its options, its delivery.

const CHILD_TYPES = new Set(CHILD_EVENTS);
const SESSION_TYPES = new Set([...CHILD_EVENTS, "session.created", "session.moved"]);

/**
 * LRU set: a hit moves the key to the fresh end.
 * @param {Set<string>} set
 * @param {string} key
 * @param {number} cap
 */
function remember(set, key, cap) {
  set.delete(key);
  set.add(key);
  if (set.size > cap) set.delete(/** @type {string} */ (set.values().next().value));
}

/** @param {State} state */
const subagentsWanted = (state) => [...state.instances].some((inst) => !inst.disposed && inst.options.subagents);

/**
 * @param {State} state
 * @param {Instance | null} preferred
 */
function anyInstance(state, preferred) {
  if (preferred && !preferred.disposed) return preferred;
  for (const inst of state.instances) if (!inst.disposed) return inst;
  return null;
}

/**
 * The live instance of the parent's location, if it watches subagents. Nobody else acts on the child.
 * The API shows the location of a session without its workspace: when the workspace of the parent is
 * not known, an instance of its directory that watches subagents is taken.
 * @param {State} state
 * @param {{ parentDir?: string | null, parentWorkspace?: string | null }} child
 */
export function ownerOfChild(state, child) {
  if (child.parentDir === null) return null;
  /** @type {Instance | null} */
  let owner = null;
  for (const inst of state.instances) {
    if (inst.disposed || inst.dir !== child.parentDir || !inst.options.subagents) continue;
    if (child.parentWorkspace !== undefined && (inst.workspace ?? null) !== (child.parentWorkspace ?? null)) continue;
    owner = inst;
  }
  return owner;
}

/**
 * @param {State} state
 * @param {IO} io
 * @param {RawChild} raw
 */
function addChild(state, io, raw) {
  const owner = ownerOfChild(state, raw);
  /** @type {WatchedChild} */
  const child = Object.assign(createChild(raw, childSettings(owner?.options)), {
    from: owner?.options ?? null, // the options its settings were taken from
    tuned: new Set(), // settings given through the tool
    seenAt: state.obs,
    missing: 0,
    paused: false,
    seq: 0,
  });
  state.children.set(child.id, child);
  // The oldest one goes; if it acts again, it is found again.
  if (state.children.size > CHILDREN_CAP) dropChild(state, firstKey(state.children));
  (owner?.io ?? io).log({ kind: "subagent", id: child.id, parentID: child.parentID, phase: child.phase });
  return child;
}

/**
 * Takes a child out of the registry. A parent that nobody waits to locate any more is not asked about.
 * @param {State} state
 * @param {string} sessionID
 */
function dropChild(state, sessionID) {
  const child = state.children.get(sessionID);
  state.children.delete(sessionID);
  if (child) unneeded(state, child.parentID);
}

/**
 * @param {State} state
 * @param {string} parentID
 */
function unneeded(state, parentID) {
  for (const child of state.children.values()) if (child.parentID === parentID && child.parentDir === null) return;
  const job = state.locating.get(parentID);
  if (job && !job.started) {
    state.locating.delete(parentID);
    state.lookupQueue.delete(`p:${parentID}`);
  }
  state.parentRetry.delete(parentID);
}

/**
 * @param {State} state
 * @param {string} sessionID
 */
function cancelLookup(state, sessionID) {
  state.lookups.delete(sessionID);
  state.lookupQueue.delete(`s:${sessionID}`);
}

/**
 * @param {State} state
 * @param {string} sessionID
 */
function forgetChild(state, sessionID) {
  dropChild(state, sessionID);
  cancelLookup(state, sessionID);
  remember(state.notChildren, sessionID, NOT_CHILD_CAP);
}

/**
 * A session is gone: no alarms about it, nor about its children.
 * @param {State} state
 * @param {unknown} sessionID
 */
function forgetChildren(state, sessionID) {
  if (typeof sessionID !== "string") return;
  if (state.children.has(sessionID) || state.lookups.has(sessionID)) forgetChild(state, sessionID);
  for (const child of [...state.children.values()]) if (child.parentID === sessionID) forgetChild(state, child.id);
}

/**
 * @param {State} state
 * @param {WatchedChild} child
 * @param {ServerEvent} event
 */
function takeEvent(state, child, event) {
  child.seenAt = state.obs;
  child.seq += 1; // what was known of it when a report was decided is not what is known now
  applyChildEvent(child, event);
}

/**
 * Where a session is, as its own events and its moves say. This is the only source of its workspace:
 * the API shows the location of a session without one, and where a child of it is says nothing about
 * it (children move on their own). The children of the session are owned by the instance there.
 * @param {State} state
 * @param {unknown} sessionID
 * @param {EventLocation | null | undefined} at
 * @param {unknown} created
 */
function noteWhere(state, sessionID, at, created) {
  if (typeof sessionID !== "string" || typeof at?.directory !== "string") return;
  const when = typeof created === "number" && Number.isFinite(created) ? created : null;
  const known = state.whereabouts.get(sessionID);
  // An event made before the one that told the place now is taken for old news, however late it was
  // seen first. A further guard behind the deduplication by id, which trusts the server's clock; not a
  // guarantee of order (a clock set back defeats it, and equal or missing times go by arrival).
  if (known && when !== null && known.at !== null && when < known.at) return;
  const where = { dir: at.directory, workspace: workspaceOf(at), at: when ?? known?.at ?? null };
  state.whereabouts.delete(sessionID);
  state.whereabouts.set(sessionID, where);
  if (state.whereabouts.size > WHEREABOUTS_CAP) state.whereabouts.delete(firstKey(state.whereabouts));
  if (known && known.dir === where.dir && known.workspace === where.workspace) return;
  for (const child of state.children.values()) {
    if (child.parentID !== sessionID) continue;
    child.parentDir = where.dir;
    child.parentWorkspace = where.workspace;
  }
  unneeded(state, sessionID);
}

/**
 * Where a child's parent is known to be, from the parent's own events: { parentDir, parentWorkspace }.
 * @param {State} state
 * @param {string} parentID
 */
function parentWhere(state, parentID) {
  const where = state.whereabouts.get(parentID);
  return where
    ? { parentDir: where.dir, parentWorkspace: where.workspace }
    : { parentDir: null, parentWorkspace: undefined };
}

/**
 * @param {State} state
 * @param {IO} io
 * @param {Instance | null} inst
 * @param {EventData} data
 * @param {ServerEvent} event
 */
function onSessionCreated(state, io, inst, data, event) {
  const sessionID = data.sessionID;
  if (typeof sessionID !== "string") return;
  const at = /** @type {EventLocation | null | undefined} */ (data.location ?? event.location);
  noteWhere(state, sessionID, at, event.created);
  if (typeof data.parentID !== "string") return void remember(state.notChildren, sessionID, NOT_CHILD_CAP);
  if (state.children.has(sessionID) || state.childOff.has(sessionID) || !subagentsWanted(state)) return;
  const child = addChild(state, io, {
    id: sessionID,
    parentID: data.parentID,
    agent: data.agent,
    title: data.title,
    ...parentWhere(state, data.parentID),
    phase: "idle",
  });
  // Events that came while the session was being looked up are its first ones.
  const lookup = state.lookups.get(sessionID);
  cancelLookup(state, sessionID);
  for (const event of lookup?.events ?? []) takeEvent(state, child, event);
  if (child.parentDir === null) requestParent(state, io, inst, child.parentID);
}

/**
 * Where is this parent? That decides who owns its children; until it is known nobody does and their
 * time stands still. One request per parent, however many children wait for it, in the same queue
 * as the lookups of sessions.
 * @param {State} state
 * @param {IO} io
 * @param {Instance | null} inst
 * @param {string} parentID
 */
function requestParent(state, io, inst, parentID) {
  if (state.locating.has(parentID)) return;
  state.locating.set(parentID, { inst, started: false });
  state.lookupQueue.add(`p:${parentID}`);
  pumpLookups(state, io);
}

/**
 * @param {State} state
 * @param {IO} io
 * @param {Instance} inst
 * @param {string} parentID
 * @param {Locating} job
 */
async function locate(state, io, inst, parentID, job) {
  /** @type {SessionInfo | null | undefined} */
  let parent = null;
  /** @type {unknown} */
  let error = null;
  try {
    parent = await withTimeout(inst.ctx.session.get({ sessionID: parentID }), API_TIMEOUT);
    if (!parent) error = Object.assign(new Error("session not found"), { status: 404 });
  } catch (caught) {
    error = caught;
  }
  if (state.locating.get(parentID) !== job) return;
  state.locating.delete(parentID);
  const waiting = [...state.children.values()].filter(
    (child) => child.parentID === parentID && child.parentDir === null,
  );
  // Nobody to tell about them.
  if (error && isNotFound(error)) {
    state.parentRetry.delete(parentID);
    for (const child of waiting) forgetChild(state, child.id);
    return;
  }
  const directory = parent?.location?.directory;
  if (typeof directory === "string") {
    state.parentRetry.delete(parentID);
    // Its workspace is known only if its own events told it, in this directory.
    const where = state.whereabouts.get(parentID);
    for (const child of waiting) {
      child.parentDir = directory;
      child.parentWorkspace = where?.dir === directory ? where.workspace : undefined;
    }
    return;
  }
  if (!waiting.length) return;
  // Not known yet: asked again, less and less often (see locateParents).
  const retry = state.parentRetry.get(parentID) ?? { tries: 0, at: 0 };
  retry.tries += 1;
  retry.at = io.mono() + Math.min(LOCATE_FIRST * 2 ** (retry.tries - 1), LOCATE_MAX);
  state.parentRetry.set(parentID, retry);
  io.log({ kind: "parent-unknown", parentID, tries: retry.tries, error: errorText(error) });
}

/**
 * Parents nobody could locate yet are asked again when their time has come.
 * @param {Run} run
 */
function locateParents({ state, io, inst }) {
  for (const child of state.children.values()) {
    if (child.parentDir !== null || state.locating.has(child.parentID)) continue;
    const retry = state.parentRetry.get(child.parentID);
    if (retry && io.mono() < retry.at) continue;
    requestParent(state, io, inst, child.parentID);
  }
}

/**
 * @param {State} state
 * @param {EventData} data
 * @param {unknown} created
 */
function onMoved(state, data, created) {
  const at = /** @type {EventLocation | null | undefined} */ (data.location);
  if (typeof data.sessionID !== "string" || typeof at?.directory !== "string") return;
  // The owner follows the parent; a child that moves stays with it.
  noteWhere(state, data.sessionID, at, created);
}

/**
 * @param {State} state
 * @param {IO} io
 * @param {Instance | null} inst
 * @param {ServerEvent} event
 */
function onChildEvent(state, io, inst, event) {
  const sessionID = event.data?.sessionID;
  // Whose ever event it is, it tells where that session is: maybe the parent of a child.
  noteWhere(state, sessionID, event.location, event.created);
  if (typeof sessionID !== "string" || state.childOff.has(sessionID) || state.notChildren.has(sessionID)) return;
  const child = state.children.get(sessionID);
  if (child) return takeEvent(state, child, event);
  const lookup = state.lookups.get(sessionID);
  if (lookup) {
    if (lookup.events.length < LOOKUP_EVENTS_CAP) lookup.events.push(event);
    return;
  }
  if (!subagentsWanted(state)) return;
  const failed = state.lookupFailed.get(sessionID);
  if (failed !== undefined && io.mono() - failed < LOOKUP_RETRY) return;
  lookUp(state, io, inst, sessionID, [event], "unknown");
}

/**
 * Is the session a child? Its events wait in order meanwhile. phase: what the child is known to be
 * doing. A few lookups run at a time, and only so many wait: beyond that a session is asked about at
 * a later event of it. Returns whether the lookup was taken.
 * @param {State} state
 * @param {IO} io
 * @param {Instance | null} inst
 * @param {string} sessionID
 * @param {ServerEvent[]} events
 * @param {ChildPhase} phase
 */
function lookUp(state, io, inst, sessionID, events, phase) {
  if (state.lookups.size >= LOOKUP_CAP) return false;
  state.lookups.set(sessionID, { events, phase, inst, started: false });
  state.lookupQueue.add(`s:${sessionID}`);
  pumpLookups(state, io);
  return true;
}

/**
 * Starts waiting lookups while there is a free slot. A lookup that was taken back is no longer in the
 * queue: what waits is only what is still wanted.
 * @param {State} state
 * @param {IO} io
 */
function pumpLookups(state, io) {
  for (const key of state.lookupQueue) {
    if (state.lookupsRunning >= LOOKUP_CONCURRENCY) return;
    state.lookupQueue.delete(key);
    const run = startLookup(state, io, key);
    if (!run) continue;
    state.lookupsRunning += 1;
    void run
      .catch((error) => io.log({ kind: "lookup-error", key, error: errorText(error) }))
      .finally(() => {
        state.lookupsRunning -= 1;
        pumpLookups(state, io);
      });
  }
}

/**
 * @param {State} state
 * @param {IO} io
 * @param {string} key
 */
function startLookup(state, io, key) {
  const id = key.slice(2);
  const sessions = key.startsWith("s:");
  const job = sessions ? state.lookups.get(id) : state.locating.get(id);
  if (!job || job.started) return null;
  const inst = anyInstance(state, job.inst);
  if (!inst) {
    (sessions ? state.lookups : state.locating).delete(id);
    return null;
  }
  job.started = true;
  return sessions
    ? discover(state, io, inst, id, /** @type {Lookup} */ (job))
    : locate(state, io, inst, id, /** @type {Locating} */ (job));
}

/**
 * @param {State} state
 * @param {IO} io
 * @param {Instance} inst
 * @param {string} sessionID
 * @param {Lookup} lookup
 */
async function discover(state, io, inst, sessionID, lookup) {
  /** @type {{ child?: boolean, session?: SessionInfo, failed?: string }} */
  let verdict;
  try {
    const session = await withTimeout(inst.ctx.session.get({ sessionID }), API_TIMEOUT);
    verdict = !session || typeof session.parentID !== "string" ? { child: false } : { child: true, session };
  } catch (error) {
    verdict = isNotFound(error) ? { child: false } : { failed: errorText(error) };
  }
  if (state.lookups.get(sessionID) !== lookup) return;
  state.lookups.delete(sessionID);
  if (verdict.failed) {
    state.lookupFailed.set(sessionID, io.mono());
    return void io.log({ kind: "lookup-failed", sessionID, error: verdict.failed });
  }
  if (!verdict.child) return void remember(state.notChildren, sessionID, NOT_CHILD_CAP);
  if (state.childOff.has(sessionID)) return;
  // A child: its session has a parent.
  const session = /** @type {SessionInfo & { parentID: string }} */ (verdict.session);
  let child = state.children.get(sessionID);
  if (!child) {
    child = addChild(state, io, {
      id: sessionID,
      parentID: session.parentID,
      agent: session.agent,
      title: session.title,
      ...parentWhere(state, session.parentID),
      phase: lookup.phase,
    });
  }
  for (const event of lookup.events) takeEvent(state, child, event);
  if (child.parentDir === null) requestParent(state, io, inst, child.parentID);
}

/**
 * Subagents at work when the plugin starts, if the server can list them (and the client of the
 * plugin offers it). They are counted from now on.
 * @param {State} state
 * @param {IO} io
 * @param {Instance} inst
 */
export async function discoverActive(state, io, inst) {
  const active = inst.ctx.session?.active;
  if (typeof active !== "function" || waiting(state, io) || !subagentsWanted(state)) return;
  /** @type {unknown} */
  let result;
  try {
    result = await withTimeout(active.call(inst.ctx.session), API_TIMEOUT);
  } catch (error) {
    return void io.log({ kind: "active-error", error: errorText(error) });
  }
  // The list itself, or an answer that has it as its data.
  const sessions = /** @type {{ data?: unknown } | null | undefined} */ (result)?.data ?? result;
  if (!sessions || typeof sessions !== "object") return;
  for (const sessionID of Object.keys(sessions)) {
    if (!sessionID.startsWith("ses") || state.children.has(sessionID) || state.lookups.has(sessionID)) continue;
    if (state.notChildren.has(sessionID) || state.childOff.has(sessionID)) continue;
    if (!lookUp(state, io, inst, sessionID, [], "running")) break;
  }
}

/**
 * @param {State} state
 * @param {CommandRecord} target
 * @param {string} text
 */
function notify(state, target, text) {
  const list = state.notices.get(target.sessionID) ?? [];
  list.push({ text, at: state.obs, dir: target.dir, workspace: target.workspace });
  state.notices.set(target.sessionID, list);
}

// ---------------------------------------------------------------------------------------------
// Tick

/**
 * One pass over all watched commands. Any instance may run it; `state.lock` makes sure one pass runs
 * at a time, and every acquisition is its own lease: a pass that lost its lease stops before its next
 * side effect, so a stale pass can neither send nor release someone else's lock.
 * @param {State} state
 * @param {IO} io
 * @param {Instance} inst
 */
export async function tick(state, io, inst) {
  if (inst.disposed || waiting(state, io)) return false;
  const tickMs = tickOf(state);
  const mono = io.mono();
  if (state.lock && mono - state.lock.since < 4 * tickMs) return false;
  if (state.lastTick !== null && mono - state.lastTick < 0.8 * tickMs) return false;

  const lease = (state.lock = { since: mono });
  // An older version may be loaded while the pass awaits: from then on it acts no more, as if its lease
  // were lost.
  const held = () => state.lock === lease && !inst.disposed && !waiting(state, io);
  try {
    // A long gap means nobody was looking (sleep, blocked loop): none of it counts.
    const raw = state.lastTick === null ? 0 : mono - state.lastTick;
    const gap = raw < 0 || raw > 2 * tickMs;
    const delta = gap ? 0 : raw;
    state.lastTick = mono;
    state.obs += delta;
    /** @type {Run} */
    const run = { state, io, inst, held, delta, gap };

    sweep(run);
    locateParents(run);
    advanceChildren(run);
    await observe(run);
    if (held()) await bind(run);
    if (held()) await enforce(run);
    if (held()) await deliver(run);
  } finally {
    if (state.lock === lease) state.lock = null;
  }
  return true;
}

/** @param {Run} run */
function sweep({ state, io }) {
  for (const [id, at] of state.done) if (state.obs - at > TOMBSTONE_TTL) state.done.delete(id);
  for (const [tag, issued] of state.issued) if (state.obs - issued.at > ISSUED_TTL) state.issued.delete(tag);
  for (const [id, entry] of state.pending) if (state.obs - entry.at > PENDING_TTL) onGone(state, id);
  // Claims of commands that are not watched any more: with the claim gone, the guard leaves too.
  // They stay for a while, so that a stop that was just asked for is still found by its guard.
  for (const [claim, at] of state.obsolete) {
    if (state.obs - at < CLAIM_LINGER) continue;
    state.obsolete.delete(claim);
    state.unsettled.delete(claim);
    void serial(state, claim, () => io.dropClaim(claim)).catch(() => {});
  }
  // A stop file that could not be written or removed is tried again, until it is as it should be.
  for (const claim of state.unsettled) void settleStop(state, io, claim).catch(() => {});
  for (const [sessionID, list] of state.notices) {
    const fresh = list.filter((notice) => state.obs - notice.at <= NOTICE_TTL);
    if (fresh.length) state.notices.set(sessionID, fresh);
    else state.notices.delete(sessionID);
  }
  for (const [sessionID, at] of state.lookupFailed)
    if (io.mono() - at >= LOOKUP_RETRY) state.lookupFailed.delete(sessionID);
  // A child that has done nothing for hours is forgotten; if it acts again, it is found again.
  for (const child of [...state.children.values()]) {
    if (child.phase !== "running" && !child.checkAt && state.obs - child.seenAt > CHILD_IDLE_TTL)
      dropChild(state, child.id);
  }
  /** @type {Set<string>} */
  const watched = new Set();
  for (const rec of state.shells.values()) watched.add(rec.sessionID);
  for (const child of state.children.values()) watched.add(child.parentID);
  for (const [sessionID, book] of state.sessions) {
    book.wakes = book.wakes.filter((at) => state.obs - at < DAY);
    // What was sent last is remembered for a day: with resume off it decides whether more may follow.
    const recent = book.sentObs !== null && state.obs - book.sentObs < DAY;
    if (!book.wakes.length && !recent && !watched.has(sessionID) && !state.notices.has(sessionID))
      state.sessions.delete(sessionID);
  }
}

/**
 * The clocks of the children. A child's time runs only while the instance of its parent's location is
 * there and the pass follows the last one without a gap; after a pause, silence is counted afresh.
 * @param {Run} run
 */
function advanceChildren({ state, delta, gap }) {
  for (const child of state.children.values()) {
    const owner = ownerOfChild(state, child);
    if (!owner) {
      child.paused = true;
      continue;
    }
    // The defaults of its owner, which may have been unknown when it was found, or changed with the
    // parent's location; settings the parent gave through the tool stay.
    if (child.from !== owner.options) {
      child.from = owner.options;
      const defaults = childSettings(owner.options);
      for (const key of /** @type {(keyof typeof defaults)[]} */ (Object.keys(defaults)))
        if (!child.tuned.has(key)) Object.assign(child.settings, { [key]: defaults[key] });
    }
    child.clock += delta;
    if (gap || child.paused) restartChild(child);
    child.paused = false;
  }
}

/**
 * The foreground command a child is waiting for in its open call: how long its output has been quiet.
 * @param {State} state
 * @param {WatchedChild} child
 * @returns {Foreground | null}
 */
function foregroundOf(state, child) {
  /** @type {Set<string | null>} */
  const open = new Set([...child.calls.values()].map((call) => call.id));
  for (const rec of state.shells.values()) {
    if (rec.sessionID !== child.id || rec.background || !open.has(rec.callID)) continue;
    return { quietFor: rec.clock - Math.max(rec.lastGrowth, rec.okSince) };
  }
  return null;
}

/**
 * Commands of the child still running: after its turn they are what it waits for.
 * @param {State} state
 * @param {string} sessionID
 */
function commandsOf(state, sessionID) {
  let count = 0;
  for (const rec of state.shells.values()) if (rec.sessionID === sessionID) count += 1;
  for (const { raw } of state.pending.values()) if (raw.sessionID === sessionID) count += 1;
  return count;
}

/**
 * What was thrown, as the watchdog reads it: through optional chaining only, whatever it is.
 * @param {unknown} error
 */
const errorLike = (error) => /** @type {ErrorLike | null | undefined} */ (error);

/** @param {unknown} error */
const errorCode = (error) => String(errorLike(error)?.code ?? errorLike(error)?.name ?? "error");

/**
 * The message of what was thrown, or the thing itself, as text.
 * @param {unknown} error
 */
export const errorText = (error) => String(errorLike(error)?.message ?? error);

/** @param {number} byte */
const isTerminator = (byte) => byte === 0x0a || byte === 0x0d;

/**
 * Cuts complete lines out of freshly read bytes. The unfinished last line stays unread, so a partial
 * line (or half of a UTF-8 character) never looks like new output.
 * Returns { text, consumed }: consumed is how far the read offset may advance.
 * @param {Buffer} buffer
 * @param {boolean} skipFirst
 */
export function takeLines(buffer, skipFirst) {
  let from = 0;
  if (skipFirst) {
    // The read started in the middle of the output: its first line is incomplete.
    const first = buffer.findIndex(isTerminator);
    from = first < 0 ? 0 : first + 1;
  }
  let end = buffer.length - 1;
  while (end >= from && !isTerminator(buffer[end])) end--;
  if (end >= from) return { text: buffer.subarray(from, end + 1).toString("utf8"), consumed: end + 1 };
  if (buffer.length - from >= MAX_LINE)
    return { text: buffer.subarray(from).toString("utf8"), consumed: buffer.length };
  return { text: "", consumed: from };
}

/** @param {Run} run */
async function observe({ state, io, held, delta, gap }) {
  for (const rec of [...state.shells.values()]) {
    if (state.shells.get(rec.id) !== rec) continue;
    // Until this pass has looked at the output, nothing is known about the command right now.
    rec.fresh = false;
    if (!ownerOf(state, rec)) {
      taint(rec);
      continue;
    }
    rec.clock += delta;
    if (gap) taint(rec);

    if (!io.alive(rec.pid)) {
      // The exit event normally arrives first; this covers a lost one.
      if (++rec.missing >= 2) {
        log(state, io, rec, { kind: "vanished", id: rec.id, pid: rec.pid });
        onGone(state, rec.id);
      }
      continue;
    }
    rec.missing = 0;

    // The record takes an observation only as a whole: nothing of a failed or outdated one is kept,
    // so the same bytes are simply read again on the next pass.
    const rev = rec.rev;
    const current = () => state.shells.get(rec.id) === rec && rec.rev === rev;
    /** @type {import("./core.js").Sample & { ino: number, size: number, offset: number }} */
    let seen;
    try {
      const info = await io.stat(rec.file);
      if (!held()) return;
      if (!current()) continue;
      // Another file, or a truncated one: read it from the start.
      const restart = (rec.ino !== null && info.ino !== rec.ino) || info.size < rec.offset;
      seen = {
        ino: info.ino,
        size: info.size,
        offset: restart ? 0 : rec.offset,
        grew: restart || info.size !== rec.size,
        lines: /** @type {string[]} */ ([]),
        sampled: false,
      };
      if (seen.grew && info.size > seen.offset) {
        let start = seen.offset;
        if (info.size - start > MAX_READ) {
          start = info.size - MAX_READ;
          seen.sampled = true;
        }
        const buffer = await io.read(rec.file, start, info.size - start);
        if (!held()) return;
        if (!current()) continue;
        const taken = takeLines(buffer, seen.sampled);
        seen.offset = start + taken.consumed;
        seen.lines = splitLines(taken.text);
      }
    } catch (error) {
      if (!held()) return;
      if (current()) setObserve(rec, errorCode(error));
      continue;
    }
    if (!ownerOf(state, rec)) {
      taint(rec);
      continue;
    }
    rec.ino = seen.ino;
    rec.size = seen.size;
    rec.offset = seen.offset;
    setObserve(rec, "ok");
    const before = progressAt(rec);
    absorb(rec, seen);
    // New output of a foreground command is progress of the subagent that waits for it.
    const callID = rec.callID;
    const child = callID && !rec.background ? state.children.get(rec.sessionID) : undefined;
    if (child && callID && progressAt(rec) !== before) childShellOutput(child, callID);
  }
}

/** @param {CommandRecord} rec */
function disarm(rec) {
  for (const key of KILL_SETTINGS) rec.settings[key] = 0;
  rec.rev += 1;
}

/**
 * Takes the kill limits from a command for good, and says so if it had any.
 * @param {State} state
 * @param {CommandRecord} rec
 * @param {string} why
 */
function unbind(state, rec, why) {
  const armed = killArmed(rec.settings);
  if (rec.claim && !state.obsolete.has(rec.claim)) state.obsolete.set(rec.claim, state.obs);
  rec.tag = null;
  rec.claim = null;
  rec.bound = false;
  disarm(rec);
  if (!armed) return;
  rec.notes.push(`kill limits (${why})`);
  notify(state, rec, killOffNotice(rec, `because ${why}`));
}

/**
 * A kill limit comes into force when the guard of the command is seen to have made the claim that was
 * prepared for it, for the very shell the command runs in. A claim made by anything else, or by
 * nobody within two passes, is never used.
 * @param {Run} run
 */
async function bind({ state, io, held }) {
  for (const rec of [...state.shells.values()]) {
    const waiting = () =>
      state.shells.get(rec.id) === rec && rec.tag !== null && !rec.bound && ownerOf(state, rec) !== null;
    if (!waiting()) continue;
    let claimed;
    try {
      claimed = await io.readClaim(/** @type {string} */ (rec.claim));
    } catch {
      claimed = null;
    }
    if (!held()) return;
    if (!waiting()) continue;
    if (claimed === String(rec.pid)) rec.bound = true;
    else if (claimed) unbind(state, rec, "its claim was made by another process");
    else if (++rec.claimTries >= CLAIM_TRIES) unbind(state, rec, "its guard did not start");
    if (!rec.tag) log(state, io, rec, { kind: "kill-off", id: rec.id, pid: rec.pid, claimed });
  }
}

/**
 * Runs the operations on the files of one claim one after another, whoever asks for them.
 * @template T
 * @param {State} state
 * @param {string} claim
 * @param {() => Promise<T>} operation
 */
function serial(state, claim, operation) {
  const before = state.ops.get(claim) ?? Promise.resolve();
  const next = before.then(operation, operation);
  const settled = next.then(
    () => {},
    () => {},
  );
  state.ops.set(claim, settled);
  void settled.then(() => {
    if (state.ops.get(claim) === settled) state.ops.delete(claim);
  });
  return next;
}

/**
 * Makes the stop file of a claim say what the record says at the moment the operation runs: there if
 * the command is to be stopped, not there otherwise. Because it looks at the record when it runs, and
 * runs after everything asked before it, it does not matter who asked, in which order, or how late.
 * Resolves to true when a stop is in place.
 * @param {State} state
 * @param {IO} io
 * @param {string} claim
 */
function settleStop(state, io, claim) {
  return serial(state, claim, async () => {
    let wanted = false;
    for (const rec of state.shells.values()) if (rec.claim === claim && rec.killed) wanted = true;
    try {
      if (wanted) await io.requestStop(claim);
      else await io.cancelStop(claim);
    } catch (error) {
      // A stop that should be gone and is not could still be acted on: remember to try again. (A
      // stop that could not be written is given up by the caller instead: the limit is switched off.)
      if (!wanted) state.unsettled.add(claim);
      throw error;
    }
    state.unsettled.delete(claim);
    return wanted;
  });
}

/**
 * Automatic kill, for commands that were launched with a kill limit. Nothing is signalled from here:
 * the guard of the command is told to stop it, and stops the process group it lives in.
 * @param {Run} run
 */
async function enforce({ state, io, held }) {
  for (const rec of [...state.shells.values()]) {
    if (!held()) return;
    if (state.shells.get(rec.id) !== rec || !ownerOf(state, rec)) continue;
    if (rec.killed) {
      const waited = rec.clock - rec.killed.at;
      if (rec.killed.written && !rec.killed.reported && waited >= STOP_PATIENCE) {
        rec.killed.reported = true;
        notify(state, rec, stillRunningNotice(rec, waited));
        log(state, io, rec, { kind: "still-running", id: rec.id, pid: rec.pid });
      }
      continue;
    }
    const reason = killReason(rec);
    if (!reason) continue;
    // The decision is made and recorded here, under the lease, with nothing awaited since the checks
    // above. What follows only carries it out, and belongs to this decision alone: if the record has
    // moved on by the time the file is written (the limit switched off, the command gone), the file
    // is settled according to the record as it then is, and nothing else is touched.
    /** @type {import("./core.js").Killed} */
    const decision = { setting: reason.setting, text: reason.text, at: rec.clock, written: false, reported: false };
    rec.killed = decision;
    let failure = null;
    try {
      // killReason() holds only for a command with a tag, and so with a claim.
      await settleStop(state, io, /** @type {string} */ (rec.claim));
    } catch (error) {
      failure = `the stop could not be requested (${errorCode(error)})`;
    }
    if (state.shells.get(rec.id) !== rec || rec.killed !== decision) continue;
    if (failure) {
      rec.killed = null;
      disarm(rec);
      notify(state, rec, killRefusedNotice(rec, reason, failure));
      log(state, io, rec, { kind: "kill-refused", id: rec.id, pid: rec.pid, why: failure });
      continue;
    }
    decision.written = true;
    notify(state, rec, killNotice(rec, reason));
    log(state, io, rec, { kind: "kill", id: rec.id, pid: rec.pid, why: reason.text });
  }
}

// ---------------------------------------------------------------------------------------------
// Delivery

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @returns {Promise<T>}
 */
function withTimeout(promise, ms) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<never>} */
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** @param {unknown} thrown */
function isNotFound(thrown) {
  const error = errorLike(thrown);
  const text = `${error?._tag ?? ""} ${error?.name ?? ""} ${error?.code ?? ""} ${error?.message ?? ""}`;
  return error?.status === 404 || /not.?found/i.test(text);
}

/**
 * @param {State} state
 * @param {string} sessionID
 */
function bookOf(state, sessionID) {
  let book = state.sessions.get(sessionID);
  if (!book) state.sessions.set(sessionID, (book = { wakes: [], sentWall: 0, sentObs: null, missing: 0 }));
  return book;
}

/**
 * A report due about a command, or about a subagent, with what it was decided from.
 * @typedef {{ rec: CommandRecord, owner: Instance, decision: Decision, rev: number, tail?: string[] | null }} CommandItem
 * @typedef {{ child: WatchedChild, owner: Instance, decision: ChildDecision, rev: number, seq: number, atWork?: boolean }} ChildItem
 */

/**
 * What is due for one session. owner: the instance the message goes out through; first: the owner of
 * the first thing to report.
 * @typedef {{ owner: Instance, first: Instance, items: CommandItem[], children: ChildItem[] }} Batch
 */

/** @param {Run} run */
async function deliver(run) {
  const { state } = run;
  /** @type {Map<string, Batch>} */
  const batches = new Map();
  /**
   * @param {string} sessionID
   * @param {Instance} owner
   */
  const batchOf = (sessionID, owner) => {
    if (!batches.has(sessionID)) batches.set(sessionID, { owner, first: owner, items: [], children: [] });
    return /** @type {Batch} */ (batches.get(sessionID));
  };
  for (const rec of state.shells.values()) {
    const owner = ownerOf(state, rec);
    if (!owner) continue;
    expireSnooze(rec, owner.options);
    const decision = decide(rec, owner.options);
    if (decision.stall || decision.periodic)
      batchOf(rec.sessionID, owner).items.push({ rec, owner, decision, rev: rec.rev });
  }
  // A child is reported to its parent, together with the parent's own commands.
  for (const child of state.children.values()) {
    const owner = ownerOfChild(state, child);
    if (!owner) continue;
    settleChild(child, owner.options);
    expireChildSnooze(child, owner.options);
    const decision = decideChild(child, owner.options);
    if (decision.stall)
      batchOf(child.parentID, owner).children.push({ child, owner, decision, rev: child.rev, seq: child.seq });
  }
  for (const [sessionID, notices] of state.notices) {
    const owner = ownerOf(state, notices[0]);
    if (owner) batchOf(sessionID, owner);
  }
  for (const [sessionID, batch] of batches) batch.owner = delivererOf(state, sessionID, batch);
  // Sessions are independent: one that hangs or fails must not hold back the others.
  const sessions = [...batches];
  const results = await Promise.allSettled(sessions.map(([sessionID, batch]) => deliverSession(run, sessionID, batch)));
  for (const [index, result] of results.entries()) {
    if (result.status !== "rejected") continue;
    const [sessionID, batch] = sessions[index];
    const error = String(errorLike(result.reason)?.stack ?? result.reason);
    (batch.owner.io ?? run.io).log({ kind: "deliver-error", sessionID, error });
  }
}

/**
 * The instance a message to a session goes out through, with its options for waking the session and
 * its budget: that of where the session is now, as far as it is known (its own events or moves, or
 * the parent's location of its children); else the owner of the first thing to report.
 * @param {State} state
 * @param {string} sessionID
 * @param {Batch} batch
 */
function delivererOf(state, sessionID, batch) {
  const where = state.whereabouts.get(sessionID);
  const there = where ? ownerOf(state, { dir: where.dir, workspace: where.workspace }) : null;
  return there ?? batch.children[0]?.owner ?? batch.first;
}

/**
 * @param {Run} run
 * @param {string} sessionID
 * @param {Batch} batch
 */
async function deliverSession({ state, io: tickIO, held }, sessionID, batch) {
  const { owner, items, children } = batch;
  const io = owner.io ?? tickIO;
  const options = owner.options;
  const book = bookOf(state, sessionID);
  const budgetLeft = () => options.maxWakes === 0 || book.wakes.length < options.maxWakes;
  // A stall report needs room in the session budget, unless the agent asked for the check (snooze).
  // Commands and children of a session share it.
  /** @param {{ decision: Decision | ChildDecision }} item */
  const wanted = ({ decision }) => decision.periodic || decision.forced || (decision.stall && budgetLeft());
  if (!state.notices.has(sessionID) && !items.some(wanted) && !children.some(wanted)) return;

  /** @type {SessionInfo | null | undefined} */
  let session;
  try {
    session = await withTimeout(owner.ctx.session.get({ sessionID }), API_TIMEOUT);
    if (!session) throw Object.assign(new Error("session not found"), { status: 404 });
  } catch (error) {
    if (!held()) return;
    io.log({ kind: "session-error", sessionID, error: errorText(error) });
    if (isNotFound(error) && ++book.missing >= 2) forgetSession(state, sessionID);
    return;
  }
  if (!held() || owner.disposed) return;
  book.missing = 0;
  const time = session.time ?? {};
  // Archived: nothing goes out to it and no report is counted (kill notices are dropped, as ever);
  // whether it still is, the next pass asks.
  if (time.archived) return void state.notices.delete(sessionID);
  if (Number(time.busy ?? 0) > Number(time.idle ?? 0)) return;
  // Without resume a message just sits in the inbox: one at a time, until the session moves again.
  if (!options.resume && book.sentWall && Number(time.busy ?? 0) <= book.sentWall) return;

  // Every command and every child is decided by its own owner, the message goes out through the
  // session's; none of them may have changed meanwhile.
  /** @param {CommandItem} item */
  const current = (item) =>
    state.shells.get(item.rec.id) === item.rec &&
    item.rec.rev === item.rev &&
    !item.rec.killed &&
    ownerOf(state, item.rec) === item.owner;
  // A child is reported by its owner only: a parent that moved meanwhile has another one.
  /** @param {ChildItem} item */
  const currentChild = (item) =>
    state.children.get(item.child.id) === item.child &&
    item.child.rev === item.rev &&
    ownerOfChild(state, item.child) === item.owner;
  let live = items.filter((item) => current(item) && wanted(item));
  let kids = children.filter((item) => currentChild(item) && wanted(item));
  await Promise.all([
    ...live.map(async (item) => (item.tail = await readTail(io, item.rec, item.owner.options.tailLines))),
    ...kids.map(async (item) => (item.atWork = await stillAtWork(state, io, owner, item))),
  ]);
  if (!held() || owner.disposed) return;
  // The session moved meanwhile: its message goes out through the instance of where it is now, with
  // that one's options, at the next pass. Nothing was counted yet.
  if (delivererOf(state, sessionID, batch) !== owner) {
    return void io.log({ kind: "deliverer-changed", sessionID });
  }

  // From here to the send nothing awaits: what is committed is exactly what goes out.
  live = live.filter((item) => current(item) && wanted(item));
  // A child is decided again: progress that came in meanwhile takes its report back.
  kids = kids.filter((item) => {
    if (!item.atWork || !currentChild(item)) return false;
    item.decision = decideChild(item.child, item.owner.options);
    return item.decision.stall && wanted(item);
  });
  const notices = state.notices.get(sessionID) ?? [];
  if (!live.length && !kids.length && !notices.length) return;

  // Every report is committed on trial: one that does not fit into the message is taken back, and
  // comes first in the next one. A report that was not shown never counts.
  const wall = io.wall();
  /**
   * @typedef {object} Entry
   * @property {CommandRecord | WatchedChild} rec
   * @property {boolean} stall
   * @property {() => import("./core.js").Outcome} commit
   * @property {(outcome: import("./core.js").Outcome) => string} text
   */
  /** @type {Entry[]} */
  const pending = [
    ...live.map((item) => ({
      rec: item.rec,
      stall: item.decision.stall,
      commit: () => commit(item.rec, item.decision, item.owner.options),
      /** @param {import("./core.js").Outcome} outcome */
      text: (outcome) => reportBlock({ ...item, outcome, tail: item.tail ?? null }),
    })),
    ...kids.map((item) => ({
      rec: item.child,
      stall: true,
      commit: () => commitChild(item.child, item.decision, item.owner.options),
      /** @param {import("./core.js").Outcome} outcome */
      text: (outcome) => childBlock({ ...item, outcome, shell: foregroundOf(state, item.child), wall }),
    })),
  ].sort((x, y) => y.rec.deferred - x.rec.deferred);
  const entries = pending.map((entry) => {
    const mark = reportMark(entry.rec);
    return { ...entry, mark, block: { id: entry.rec.id, text: entry.text(entry.commit()) } };
  });
  const blocks = entries.map((entry) => entry.block);
  const texts = notices.map((notice) => notice.text);
  const lastWake = options.maxWakes > 0 && book.wakes.length + 1 === options.maxWakes;
  const footer =
    lastWake && entries.some((entry) => entry.stall)
      ? budgetFooter(options.maxWakes, DAY - (state.obs - (book.wakes[0] ?? state.obs)))
      : "";
  let layout = layoutMessage(blocks, texts, footer);
  // The footer speaks of a stall report that uses the budget up: without one in the message, it goes.
  if (footer && !entries.some((entry) => entry.stall && layout.shown.has(entry.block.id)))
    layout = layoutMessage(blocks, texts, "");
  /** @type {typeof entries} */
  const sent = [];
  for (const entry of entries) {
    if (layout.shown.has(entry.block.id)) {
      entry.rec.deferred = 0;
      sent.push(entry);
    } else {
      takeBack(entry.rec, entry.mark);
      entry.rec.deferred += 1;
    }
  }
  if (sent.some((entry) => entry.stall)) book.wakes.push(state.obs);
  // Notices that did not fit wait for the next message as well.
  const waitingNotices = notices.filter((_, index) => !layout.shownNotices.has(index));
  if (waitingNotices.length) state.notices.set(sessionID, waitingNotices);
  else state.notices.delete(sessionID);
  book.sentWall = io.wall();
  book.sentObs = state.obs;

  // Whatever happens to this call, it was the attempt: counters already moved, so a failing API is
  // not hammered on every tick.
  try {
    await withTimeout(
      owner.ctx.session.synthetic({ sessionID, text: layout.text, delivery: "queue", resume: options.resume }),
      API_TIMEOUT,
    );
    /** @param {Map<string, unknown>} map */
    const ids = (map) => sent.filter((entry) => map.get(entry.rec.id) === entry.rec).map((entry) => entry.rec.id);
    io.log({
      kind: "report",
      sessionID,
      shells: ids(state.shells),
      subagents: ids(state.children),
      notices: layout.shownNotices.size,
    });
  } catch (error) {
    io.log({ kind: "send-failed", sessionID, error: errorText(error) });
  }
}

/**
 * Is the child still there and at work, as the server sees it? One that is gone is forgotten after a
 * second answer of the kind; one the server calls idle ended its turn without the event of it.
 * @param {State} state
 * @param {IO} io
 * @param {Instance} owner
 * @param {ChildItem} item
 */
async function stillAtWork(state, io, owner, item) {
  const { child } = item;
  /** @type {SessionInfo | null | undefined} */
  let session;
  try {
    session = await withTimeout(owner.ctx.session.get({ sessionID: child.id }), API_TIMEOUT);
    if (!session) throw Object.assign(new Error("session not found"), { status: 404 });
  } catch (error) {
    if (state.children.get(child.id) !== child) return false;
    io.log({ kind: "subagent-error", id: child.id, error: errorText(error) });
    if (isNotFound(error) && ++child.missing >= 2) forgetChild(state, child.id);
    return false;
  }
  if (state.children.get(child.id) !== child) return false;
  child.missing = 0;
  const time = session.time ?? {};
  // Archived: no report about it now, and none counted; whether it still is, the next pass asks.
  if (time.archived) return false;
  if (typeof time.idle === "number" && Number.isFinite(time.idle) && time.idle > Number(time.busy ?? 0)) {
    // An answer older than the events taken in since the decision says nothing about now: a new turn
    // may have started meanwhile. Those events decide instead (the report is decided again).
    if (child.seq !== item.seq) return true;
    applyChildEvent(child, { type: "session.idle", data: { sessionID: child.id } });
    io.log({ kind: "subagent-idle", id: child.id });
    return false;
  }
  return true;
}

/**
 * @param {IO} io
 * @param {CommandRecord} rec
 * @param {number} maxLines
 */
async function readTail(io, rec, maxLines) {
  if (maxLines <= 0) return null;
  try {
    const info = await io.stat(rec.file);
    if (!info.size) return [];
    const start = Math.max(0, info.size - TAIL_READ);
    const buffer = await io.read(rec.file, start, info.size - start);
    let text = buffer.toString("utf8");
    if (start > 0) text = text.slice(text.search(/[\r\n]/) + 1);
    return tailLines(text, maxLines);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Tool

const TOOL_FIELDS = new Set(["id", "off", "snooze", "silence", "loop", "report", "killSilence", "killRuntime"]);

/**
 * Children of a session that are watched: those whose owner is there and watches subagents.
 * @param {State} state
 * @param {string} sessionID
 */
function childrenOf(state, sessionID) {
  return [...state.children.values()].filter((child) => child.parentID === sessionID && ownerOfChild(state, child));
}

/**
 * @param {State} state
 * @param {WatchedChild} child
 * @param {Options} options
 */
function childText(state, child, options) {
  return childStatus(child, options, { background: commandsOf(state, child.id), shell: foregroundOf(state, child) });
}

/**
 * @param {State} state
 * @param {Instance} inst
 * @param {string} sessionID
 */
function listText(state, inst, sessionID) {
  /** @type {string[]} */
  const blocks = [];
  for (const rec of state.shells.values()) {
    if (rec.sessionID === sessionID) blocks.push(statusBlock(rec, (ownerOf(state, rec) ?? inst).options));
  }
  for (const child of childrenOf(state, sessionID))
    blocks.push(childText(state, child, /** @type {Instance} */ (ownerOfChild(state, child)).options));
  if (!blocks.length) return "No shell command or subagent of this session is being watched right now.";
  return blocks.join("\n\n");
}

/**
 * The `watchdog` tool: status and settings of the commands of the calling session and of its direct
 * subagents, of nothing else.
 * @param {State} state
 * @param {IO} io
 * @param {Instance} inst
 * @param {unknown} input
 * @param {string} sessionID
 */
export async function toolCall(state, io, inst, input, sessionID) {
  const older = waiting(state, io);
  if (older) return older.tool;
  /** @type {Record<string, unknown>} */
  const args = input && typeof input === "object" ? /** @type {Record<string, unknown>} */ (input) : {};
  const given = Object.keys(args).filter((key) => args[key] !== undefined && args[key] !== null);
  const id = typeof args.id === "string" ? args.id.trim() : "";
  if (!id) {
    const list = listText(state, inst, sessionID);
    return given.some((key) => key !== "id")
      ? `Nothing was changed: give the id of the command (sh_…) or subagent (ses_…).\n\n${list}`
      : list;
  }
  if (id.startsWith("ses_")) return childTool(state, io, inst, args, given, sessionID, id);

  const rec = state.shells.get(id);
  const own = rec?.sessionID === sessionID ? rec : null;
  if (!own) {
    return `${id} is not a watched command of this session (it may have finished, or it was launched with "# watchdog: off").\n\n${listText(state, inst, sessionID)}`;
  }

  // The whole call is checked before any part of it is applied.
  /** @type {string[]} */
  const errors = [];
  /** @type {[string, unknown][]} */
  const settingPairs = [];
  for (const key of given) {
    if (!TOOL_FIELDS.has(key)) errors.push(`unknown field "${key}"`);
    else if (key !== "id" && key !== "off" && key !== "snooze") settingPairs.push([key, args[key]]);
  }
  const parsed = parseSettings(settingPairs);
  errors.push(...parsed.errors.map((error) => error.text));
  const { patch } = parsed;
  if (args.off !== undefined && args.off !== null && typeof args.off !== "boolean")
    errors.push("off must be true or false");
  let snooze;
  if (args.snooze !== undefined && args.snooze !== null) {
    snooze = parseDuration(args.snooze);
    if (snooze === undefined) errors.push(`snooze needs a duration like 30m, or off, not "${args.snooze}"`);
  }
  if (KILL_SETTINGS.some((key) => (patch[key] ?? 0) > 0) && !own.tag) {
    errors.push(
      'a kill limit cannot be added to a command that was launched without one: give it at launch, in a comment line right under a first comment naming the job and above the first command, e.g. "# watchdog: kill-runtime=2h"',
    );
  }
  const options = (ownerOf(state, own) ?? inst).options;
  if (errors.length) return `Nothing was changed: ${errors.join("; ")}.\n\n${statusBlock(own, options)}`;

  if (args.off === true) {
    log(state, io, own, { kind: "tool", id, off: true });
    const stopping = own.killed ? " The stop it was already told to make goes ahead." : "";
    onGone(state, id);
    return `Stopped watching ${id}: no more reports and no automatic kill for it.${stopping}`;
  }
  if (Object.keys(patch).length) applySettings(own, patch);
  // Switching off the limit that fired takes the stop back, if its guard has not acted on it yet.
  let withdrawn = "";
  if (own.killed && patch[own.killed.setting] === 0) {
    own.killed = null;
    try {
      // Bounded: the answer of the tool must not hang on a file system that does. A command that was
      // told to stop has a claim.
      const settling = settleStop(state, io, /** @type {string} */ (own.claim));
      settling.catch(() => {});
      await withTimeout(settling, API_TIMEOUT);
      withdrawn =
        "\nThe stop that was asked for is taken back; if the guard of the command has already seen it, the command is being stopped all the same.";
    } catch (error) {
      withdrawn = `\nThe stop that was asked for could NOT be taken back yet (${errorCode(error)}): the command may still be stopped. The watchdog keeps trying.`;
      log(state, io, own, { kind: "withdraw-failed", id, error: errorCode(error) });
    }
  }
  if (snooze !== undefined) {
    own.checkAt = snooze > 0 ? own.clock + snooze : 0;
    own.rev += 1;
  }
  log(state, io, own, { kind: "tool", id, patch, snooze });
  return statusBlock(own, options) + withdrawn;
}

/**
 * The tool for one subagent of the calling session: silence, loop, snooze and off, checked as a whole
 * before any of it is applied.
 * @param {State} state
 * @param {IO} io
 * @param {Instance} inst
 * @param {Record<string, unknown>} args
 * @param {string[]} given
 * @param {string} sessionID
 * @param {string} id
 */
function childTool(state, io, inst, args, given, sessionID, id) {
  const child = state.children.get(id);
  const owner = child ? ownerOfChild(state, child) : null;
  if (!child || child.parentID !== sessionID || !owner) {
    return `${id} is not a watched subagent of this session (only direct subagents are, from the first event the watchdog sees of them, and not while subagents are switched off).\n\n${listText(state, inst, sessionID)}`;
  }
  /** @type {string[]} */
  const errors = [];
  /** @type {[string, unknown][]} */
  const pairs = [];
  for (const key of given) {
    if (key === "id" || key === "off" || key === "snooze") continue;
    if (key === "silence" || key === "loop") pairs.push([key, args[key]]);
    else if (TOOL_FIELDS.has(key))
      errors.push(`${key} is for shell commands; a subagent takes silence, loop (on or off), snooze and off`);
    else errors.push(`unknown field "${key}"`);
  }
  const { patch, errors: invalid } = parseChildSettings(pairs);
  errors.push(...invalid);
  if (args.off !== undefined && args.off !== null && typeof args.off !== "boolean")
    errors.push("off must be true or false");
  let snooze;
  if (args.snooze !== undefined && args.snooze !== null) {
    snooze = parseDuration(args.snooze);
    if (snooze === undefined) errors.push(`snooze needs a duration like 30m, or off, not "${args.snooze}"`);
  }
  const options = owner.options;
  if (errors.length) return `Nothing was changed: ${errors.join("; ")}.\n\n${childText(state, child, options)}`;

  /** @param {Record<string, unknown>} entry */
  const log = (entry) => (owner.io ?? io).log({ kind: "tool", id, ...entry });
  if (args.off === true) {
    forgetChild(state, id);
    state.childOff.add(id);
    log({ off: true });
    return `Stopped watching subagent ${id} until the server restarts: no more reports about it.`;
  }
  if (Object.keys(patch).length) {
    applyChildSettings(child, patch);
    for (const key of Object.keys(patch)) child.tuned.add(key);
  }
  if (snooze !== undefined) {
    child.checkAt = snooze > 0 ? child.clock + snooze : 0;
    child.rev += 1;
  }
  log({ patch, snooze });
  return childText(state, child, options);
}
