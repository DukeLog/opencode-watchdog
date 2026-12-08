// @ts-check
// Settings of a command and options of the plugin: durations, the `# watchdog:` line, opencode.json.
// Pure: no I/O and no clocks.

/** @typedef {"off" | "exact" | "shape"} LoopMode */

/**
 * Settings of one command. Durations are milliseconds; 0 is off.
 * @typedef {object} Settings
 * @property {number} silence no output, or nothing new, for this long is a stall
 * @property {LoopMode} loop what counts as something new besides bytes
 * @property {number} report a status report at this interval, whatever the command does
 * @property {number} killSilence stop the command after this long without output
 * @property {number} killRuntime stop the command after it ran this long
 */

/** @typedef {keyof Settings} SettingKey */
/** @typedef {"killSilence" | "killRuntime"} KillSetting */

/**
 * Options of the plugin from opencode.json, as understood. Durations are milliseconds.
 * @typedef {object} Options
 * @property {number} tick
 * @property {number} backoff
 * @property {number} maxInterval
 * @property {number} maxReports
 * @property {number} maxWakes
 * @property {number} tailLines
 * @property {boolean} resume
 * @property {readonly RegExp[]} ignore
 * @property {string} log
 * @property {boolean} subagents
 * @property {number} subagentSilence
 * @property {number} subagentLoopCount
 * @property {number} subagentLoopAfter
 * @property {number} subagentRetryCount
 * @property {number} subagentRetryAfter
 */

/** @typedef {{ [K in keyof Options]: Options[K] extends number ? K : never }[keyof Options]} NumberOption */
/** @typedef {{ [K in keyof Options]: Options[K] extends boolean ? K : never }[keyof Options]} FlagOption */

/**
 * One rejected setting: key is undefined for a name that is no setting.
 * @typedef {{ key: SettingKey | undefined, text: string }} SettingError
 */

/**
 * The `# watchdog:` line of a command, read but not yet checked.
 * @typedef {object} Directive
 * @property {boolean} found there is one
 * @property {boolean} off it says off
 * @property {[string, unknown][]} pairs name and value of every setting it gives
 * @property {SettingError[]} errors what could not be read at all
 */

/** @type {Readonly<Settings>} */
export const SETTING_DEFAULTS = Object.freeze({
  silence: 5 * 60_000,
  loop: "exact",
  report: 0,
  killSilence: 0,
  killRuntime: 0,
});

/** @type {Readonly<Options>} */
export const OPTION_DEFAULTS = Object.freeze({
  tick: 30_000,
  backoff: 2,
  maxInterval: 60 * 60_000,
  maxReports: 4,
  maxWakes: 20,
  tailLines: 15,
  resume: true,
  ignore: Object.freeze([]),
  log: "",
  subagents: true,
  subagentSilence: 15 * 60_000,
  subagentLoopCount: 5,
  subagentLoopAfter: 5 * 60_000,
  subagentRetryCount: 3,
  subagentRetryAfter: 2 * 60_000,
});

/** @type {readonly KillSetting[]} */
export const KILL_SETTINGS = Object.freeze(["killSilence", "killRuntime"]);
export const DAY = 24 * 60 * 60_000;

const MIN_DURATION = 1000;

// ---------------------------------------------------------------------------------------------
// Durations

/** @type {Record<string, number>} */
const UNITS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
// Longest names first: the regex is sticky and must not stop at "h" in "hours".
const UNIT = "milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d";
const SEGMENT = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${UNIT})\\s*`, "y");
export const OFF_WORDS = new Set(["off", "no", "none", "never", "false", "disabled", "0"]);

/**
 * "90s", "5m", "1h30m", "2 hours"; a bare number is seconds; "off"/false/0 is 0 (disabled).
 * Returns milliseconds, or undefined when the value is not a duration.
 * @param {unknown} value
 * @returns {number | undefined}
 */
export function parseDuration(value) {
  if (value === false || value === null) return 0;
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? clampDuration(value * 1000) : undefined;
  if (typeof value !== "string") return undefined;
  const text = value.trim().toLowerCase();
  if (OFF_WORDS.has(text)) return 0;
  if (/^\d+(?:\.\d+)?$/.test(text)) return clampDuration(Number(text) * 1000);
  let total = 0;
  let pos = 0;
  while (pos < text.length) {
    SEGMENT.lastIndex = pos;
    const match = SEGMENT.exec(text);
    if (!match) return undefined;
    const unit = match[2].startsWith("ms") || match[2].startsWith("mil") ? "ms" : match[2][0];
    total += Number(match[1]) * UNITS[unit];
    pos = SEGMENT.lastIndex;
  }
  return pos === 0 ? undefined : clampDuration(total);
}

/** @param {number} ms */
function clampDuration(ms) {
  if (!Number.isFinite(ms)) return undefined;
  return ms <= 0 ? 0 : Math.max(MIN_DURATION, Math.round(ms));
}

/** @param {number} ms */
export function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours === 0) return minutes < 5 && seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}

/** @param {number} ms */
export const formatSetting = (ms) => (ms > 0 ? formatDuration(ms).replace(/ /g, "") : "off");

// ---------------------------------------------------------------------------------------------
// Settings

// Maps and lists of pairs, not plain objects, wherever a name comes from outside: "constructor" must
// not be found on a prototype, and "__proto__" must not vanish when it is stored.
/** @type {Map<string, SettingKey>} */
const SETTING_KEYS = new Map([
  ["silence", "silence"],
  ["loop", "loop"],
  ["report", "report"],
  ["killsilence", "killSilence"],
  ["killruntime", "killRuntime"],
]);
/** @type {Record<SettingKey, string>} */
const SETTING_LABELS = {
  silence: "silence",
  loop: "loop",
  report: "report",
  killSilence: "kill-silence",
  killRuntime: "kill-runtime",
};

/** @param {unknown} key */
export function settingKey(key) {
  return SETTING_KEYS.get(
    String(key)
      .toLowerCase()
      .replace(/[-_\s]/g, ""),
  );
}

/**
 * @param {unknown} value
 * @returns {LoopMode | undefined}
 */
function parseLoop(value) {
  if (value === true) return "exact";
  if (value === false || value === null) return "off";
  const text = String(value).trim().toLowerCase();
  if (text === "exact" || text === "shape") return text;
  if (text === "on" || text === "true" || text === "yes") return "exact";
  return OFF_WORDS.has(text) ? "off" : undefined;
}

/**
 * Validates setting values, given as [name, value] pairs or as an object. Returns { patch, errors }:
 * canonical keys with parsed values, and one { key, text } per rejected entry (key is undefined for
 * an unknown name).
 * @param {[string, unknown][] | Record<string, unknown> | null | undefined} input
 */
export function parseSettings(input) {
  /** @type {Partial<Settings>} */
  const patch = {};
  /** @type {SettingError[]} */
  const errors = [];
  const seen = new Set();
  for (const [rawKey, rawValue] of Array.isArray(input) ? input : Object.entries(input ?? {})) {
    if (rawValue === undefined) continue;
    const key = settingKey(rawKey);
    if (!key) {
      errors.push({ key: undefined, text: `unknown setting "${rawKey}"` });
      continue;
    }
    // "killRuntime" and "kill-runtime" are one setting: two values for it cannot both be meant.
    if (seen.has(key)) errors.push({ key, text: `${SETTING_LABELS[key]} is given more than once` });
    seen.add(key);
    if (key === "loop") {
      const mode = parseLoop(rawValue);
      if (mode) patch.loop = mode;
      else errors.push({ key, text: `loop must be off, exact or shape, not "${rawValue}"` });
      continue;
    }
    const ms = parseDuration(rawValue);
    if (ms === undefined) {
      errors.push({
        key,
        text: `${SETTING_LABELS[key]} needs a duration like 90s, 5m, 1h30m or off, not "${rawValue}"`,
      });
    } else patch[key] = ms;
  }
  return { patch, errors };
}

/**
 * Automatic kill needs settings that were understood completely. One unreadable entry of any kind, and
 * nothing is killed: a typo must never leave a limit armed that the author meant to change.
 * @param {Settings} settings
 */
function disarm(settings) {
  for (const key of KILL_SETTINGS) settings[key] = 0;
}

/**
 * Settings of one command: defaults overlaid with its directive.
 * @param {Settings} defaults
 * @param {Directive} [directive]
 */
export function resolveSettings(defaults, directive) {
  const { patch, errors } = parseSettings(directive?.pairs ?? []);
  const all = [...(directive?.errors ?? []), ...errors];
  const settings = { ...defaults, ...patch };
  const notes = all.map((error) => error.text);
  if (all.length && killArmed(settings)) {
    disarm(settings);
    notes.push("automatic kill is off for this command, because its settings were not understood completely");
  }
  return { settings, notes };
}

// The value starts at its first non-space character: no `\s*` next to `.*`, so matching stays linear.
export const DIRECTIVE = /^\s*#+\s*watchdog\s*:\s*(\S.*)?$/i;
// Shells where a first line starting with "#" is a comment.
const DIRECTIVE_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh", "mksh", "fish", "pwsh", "powershell"]);

/** @param {unknown} shell */
export function shellName(shell) {
  return (
    String(shell ?? "")
      .split(/[\\/]/)
      .pop() ?? ""
  )
    .toLowerCase()
    .replace(/\.exe$/, "");
}

// The head of a command: the comment lines it opens with. Nothing runs before them, and no quote or
// heredoc can be open across them. So the head is the only place where text is read as settings, and
// its end is the only place where lines are put into a command (see addTag). A comment that ends in a
// backslash is not taken as part of it: nothing is to depend on how a shell reads that.
/** @param {string} line */
export const isHeadLine = (line) => /^[ \t]*#/.test(line) && !line.endsWith("\\");

/**
 * Per-command settings: a comment among the comment lines the command opens with.
 *
 *     # train the ranking model
 *     # watchdog: report=5m silence=off
 *     ./train.sh
 *
 * The line above it is for the reader: lists of running commands show the first line of a command.
 * Nothing below the head is looked at, so text inside quotes or heredocs is never read as settings.
 * Applied only for shells known to treat those lines as comments.
 * @param {unknown} command
 * @param {unknown} shell
 * @returns {Directive}
 */
export function parseDirective(command, shell) {
  /** @type {Directive} */
  const none = { found: false, off: false, pairs: [], errors: [] };
  if (!DIRECTIVE_SHELLS.has(shellName(shell))) return none;
  /** @type {string[]} */
  const tokens = [];
  let found = false;
  for (const line of String(command ?? "").split(/\r?\n/)) {
    if (!isHeadLine(line)) break;
    const match = DIRECTIVE.exec(line);
    if (!match) continue;
    found = true;
    tokens.push(
      ...(match[1] ?? "")
        .trim()
        .split(/[\s,]+/)
        .filter(Boolean),
    );
  }
  if (!found) return none;
  /** @type {Directive} */
  const directive = { found: true, off: false, pairs: [], errors: [] };
  for (const token of tokens) {
    if (/^(?:off|disabled?|none)$/i.test(token)) {
      directive.off = true;
      continue;
    }
    const eq = token.indexOf("=");
    const name = eq < 0 ? token : token.slice(0, eq);
    const key = settingKey(name);
    if (!key && eq <= 0) {
      directive.errors.push({ key: undefined, text: `could not read "${token}" (expected name=value)` });
      continue;
    }
    // A setting named without a value is kept, so that it is rejected under its own name.
    directive.pairs.push([name, eq < 0 ? "" : token.slice(eq + 1).replace(/^["']|["']$/g, "")]);
  }
  return directive;
}

/**
 * Plugin options from opencode.json. Bad values fall back to defaults and are listed in errors.
 * @param {unknown} raw
 */
export function parseOptions(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  /** @type {string[]} */
  const errors = [];
  /** @type {[string, unknown][]} */
  const settingPairs = [];
  /** @type {Map<string, unknown>} */
  const rest = new Map();
  for (const [key, value] of Object.entries(input)) {
    if (settingKey(key)) settingPairs.push([key, value]);
    else rest.set(key, value);
  }
  const parsed = parseSettings(settingPairs);
  /** @type {Settings} */
  const settings = { ...SETTING_DEFAULTS, ...parsed.patch };
  for (const error of parsed.errors) errors.push(error.text);

  /** @type {RegExp[]} */
  const ignore = [];
  const options = { ...OPTION_DEFAULTS, ignore };
  // min 0: any duration, "off" included; off: "off" is allowed besides durations of at least min.
  /**
   * @param {NumberOption} key
   * @param {number} min
   */
  const duration = (key, min, off = false) => {
    if (rest.get(key) === undefined) return;
    const ms = parseDuration(rest.get(key));
    if (ms === undefined || (ms < min && !(off && ms === 0))) {
      const wanted =
        min > 0 ? `a duration of at least ${formatDuration(min)}${off ? " or off" : ""}` : "a duration like 5m";
      errors.push(`${key} needs ${wanted}, not "${rest.get(key)}"`);
    } else options[key] = ms;
  };
  /** @param {FlagOption} key */
  const flag = (key) => {
    const value = rest.get(key);
    if (value === undefined) return;
    if (typeof value === "boolean") options[key] = value;
    else errors.push(`${key} must be true or false, not "${value}"`);
  };
  /**
   * @param {NumberOption} key
   * @param {number} min
   * @param {number} max
   * @param {boolean} integer
   */
  const number = (key, min, max, integer) => {
    if (rest.get(key) === undefined) return;
    const value = Number(rest.get(key));
    if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
      errors.push(
        `${key} must be ${integer ? "an integer" : "a number"} from ${min} to ${max}, not "${rest.get(key)}"`,
      );
    } else options[key] = value;
  };
  duration("tick", 1000);
  duration("maxInterval", 1000);
  number("backoff", 1, 10, false);
  number("maxReports", 1, 100, true);
  number("maxWakes", 0, 10_000, true);
  number("tailLines", 0, 50, true);
  flag("resume");
  flag("subagents");
  duration("subagentSilence", MIN_DURATION, true);
  number("subagentLoopCount", 2, 1000, true);
  duration("subagentLoopAfter", 0);
  number("subagentRetryCount", 1, 1000, true);
  duration("subagentRetryAfter", 0);
  const log = rest.get("log");
  if (log !== undefined) {
    if (typeof log === "string") options.log = log;
    else errors.push("log must be a file path");
  }
  const patterns = rest.get("ignore");
  if (patterns !== undefined) {
    const list = Array.isArray(patterns) ? patterns : [patterns];
    for (const source of list) {
      try {
        ignore.push(new RegExp(String(source)));
      } catch {
        errors.push(`ignore pattern is not a valid regular expression: "${source}"`);
      }
    }
  }
  const known = new Set(Object.keys(OPTION_DEFAULTS));
  for (const key of rest.keys()) if (!known.has(key)) errors.push(`unknown option "${key}"`);
  if (errors.length) disarm(settings);
  return { options, settings, errors };
}

/** @param {Settings} settings */
export function describeSettings(settings) {
  return [
    `silence=${formatSetting(settings.silence)}`,
    `loop=${settings.loop}`,
    `report=${formatSetting(settings.report)}`,
    `kill-silence=${formatSetting(settings.killSilence)}`,
    `kill-runtime=${formatSetting(settings.killRuntime)}`,
  ].join(" ");
}

/** @param {Settings} settings */
export const killArmed = (settings) => settings.killSilence > 0 || settings.killRuntime > 0;
