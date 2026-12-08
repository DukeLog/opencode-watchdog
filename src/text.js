// @ts-check
// Text shared by the reports about commands and subagents: lines from outside, cutting by bytes, the
// message the reports go out in. Also the hash and the LRU set both kinds of record keep their memory in.

import { formatDuration } from "./settings.js";

/** @typedef {{ id: string, text: string }} Block one report, about one command or subagent */

// CSI, OSC, the string sequences (DCS, SOS, PM, APC), then any other two-byte escape (final byte
// 0x40–0x5F) that the branches before do not take.
const ANSI =
  // eslint-disable-next-line no-control-regex -- escape sequences are what is matched here
  /\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b[\x40-\x4f\x51-\x57\x59\x5a\x5c]/g;
// eslint-disable-next-line no-control-regex -- control characters are what is matched here
const CONTROL = /[\x00-\x08\v\f\x0e-\x1f\x7f]/g;

/** @param {string} line */
function cleanLine(line) {
  return line.replace(ANSI, "").replace(/\t/g, " ").replace(CONTROL, "").trimEnd();
}

/**
 * Complete text → non-empty cleaned lines. "\r" ends a line too (progress bars).
 * @param {string} text
 */
export function splitLines(text) {
  /** @type {string[]} */
  const lines = [];
  for (const raw of text.split(/\r\n|\n|\r/)) {
    const line = cleanLine(raw);
    if (line.trim() !== "") lines.push(line);
  }
  return lines;
}

const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Text from outside on one line: no control characters, bounded in bytes.
 * @param {unknown} value
 * @param {number} max
 */
export function cleanText(value, max) {
  const text = String(value ?? "")
    .replace(ANSI, "")
    .replace(BIDI, "")
    // eslint-disable-next-line no-control-regex -- control characters are what is removed here
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cutBytes(text, max);
}

/**
 * cyrb53: a 53-bit string hash, enough to tell output lines apart.
 * @param {string} text
 */
export function hash(text) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/**
 * LRU: a hit moves the entry to the fresh end, so the lines of a running loop are never evicted.
 * Returns whether the key is new.
 * @template T
 * @param {Set<T>} set
 * @param {T} key
 * @param {number} cap
 */
export function touch(set, key, cap) {
  const known = set.delete(key);
  set.add(key);
  // Not empty: it has just grown past the cap.
  if (!known && set.size > cap) set.delete(/** @type {T} */ (set.values().next().value));
  return !known;
}

// Every limit here is in UTF-8 bytes: that is what a message costs.
const OMITTED_CAP = 200;
export const MESSAGE_CAP = 6000;
export const TAG = "[watchdog]";

/** @param {string} text */
export const bytes = (text) => Buffer.byteLength(text, "utf8");

/**
 * Cuts text to at most max UTF-8 bytes, never inside a character.
 * @param {string} text
 * @param {number} max
 */
export function cutBytes(text, max) {
  if (bytes(text) <= max) return text;
  const room = max - 3; // the ellipsis takes three bytes
  let out = "";
  let used = 0;
  for (const char of text) {
    const size = bytes(char);
    if (used + size > room) break;
    out += char;
    used += size;
  }
  return max >= 3 ? `${out}…` : "";
}

/**
 * How the agent calls the tool about one command or subagent, as said in a report.
 * @param {string} id
 * @param {Record<string, string>} extra
 */
export const call = (id, extra) => `watchdog ${JSON.stringify({ id, ...extra })}`;

/**
 * Joins notices and blocks into one message of at most MESSAGE_CAP bytes. What does not fit is named
 * in one short line: commands by id, notices by count. Returns the text and what made it into it:
 * shown, the ids of blocks that are in it (the first one cut, if nothing else would fit);
 * shownNotices, the indexes of the notices that are.
 * @param {Block[]} blocks
 * @param {string[]} [notices]
 */
export function layoutMessage(blocks, notices = [], footer = "") {
  const SEP = 2; // parts are joined by an empty line
  const end = footer ? cutBytes(footer, 500) : "";
  let room = MESSAGE_CAP - OMITTED_CAP - SEP - (end ? bytes(end) + SEP : 0);
  /** @type {string[]} */
  const parts = [];
  /** @type {Set<string>} */
  const shown = new Set();
  /** @type {Set<number>} */
  const shownNotices = new Set();
  let lostNotices = 0;
  for (const [index, notice] of notices.entries()) {
    const size = bytes(notice) + SEP;
    if (size > room) lostNotices += 1;
    else {
      parts.push(notice);
      shownNotices.add(index);
      room -= size;
    }
  }
  /** @type {string[]} */
  const skipped = [];
  for (const block of blocks) {
    const size = bytes(block.text) + SEP;
    if (size <= room) {
      parts.push(block.text);
      shown.add(block.id);
      room -= size;
    } else if (!parts.length) {
      parts.push(cutBytes(block.text, room - SEP));
      shown.add(block.id);
      room = 0;
    } else skipped.push(block.id);
  }
  if (skipped.length || lostNotices) {
    const what = [];
    if (lostNotices) what.push(`${lostNotices} more notice${lostNotices === 1 ? "" : "s"} about automatic kills`);
    if (skipped.length) what.push(`also due: ${skipped.join(", ")}`);
    parts.push(cutBytes(`${TAG} Not shown, see the watchdog tool: ${what.join("; ")}`, OMITTED_CAP));
  }
  if (end) parts.push(end);
  return { text: cutBytes(parts.join("\n\n"), MESSAGE_CAP), shown, shownNotices };
}

/**
 * @param {number} maxWakes
 * @param {number} freeIn
 */
export function budgetFooter(maxWakes, freeIn) {
  return `${TAG} This used the last of ${maxWakes} stall reports allowed for this session in 24h; new stalls stay unreported for about ${formatDuration(freeIn)}. The watchdog tool still shows the state of every command.`;
}
