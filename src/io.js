// @ts-check
// Everything the watchdog does to the outside world: clocks, output files, the claims of guards, the
// log. It reads the liveness of a pid and never sends a signal.

import { appendFile, mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Where guards claim their ids: a directory only its owner can enter, with one part per server.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function defaultClaims(env = process.env) {
  const state = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(state, "opencode-watchdog", "claims");
}

/** @typedef {NodeJS.ErrnoException | null | undefined} MaybeErrno */

/**
 * Everything the watchdog does to the outside world. Times are milliseconds; tests use a fake one.
 * @typedef {object} IO
 * @property {string} platform
 * @property {() => number} mono a monotonic clock
 * @property {() => number} wall the time of day
 * @property {(file: string) => Promise<{ size: number, ino: number }>} stat
 * @property {(file: string, start: number, length: number) => Promise<Buffer>} read
 * @property {(pid: number) => boolean} alive
 * @property {(space: string) => Promise<string | null>} prepareClaims
 * @property {(claim: string) => Promise<string | null>} readClaim
 * @property {(claim: string) => Promise<void>} requestStop
 * @property {(claim: string) => Promise<void>} cancelStop
 * @property {(claim: string) => Promise<void>} dropClaim
 * @property {(text: string) => void} warn
 * @property {(entry: Record<string, unknown>) => Promise<void> | void} log
 */

/**
 * log: path of a JSON-lines log file, or "" for none.
 * claims: the directory under which every server keeps the claims of its own guards.
 * @param {{ log?: string, claims?: string }} [where]
 * @returns {IO}
 */
export function createIO({ log: logFile = "", claims = defaultClaims() } = {}) {
  /** @type {Promise<unknown> | undefined} */
  let logReady;
  // A log file that cannot be written is said once, on the console: never through the log itself.
  let logFailed = false;

  return {
    platform: process.platform,
    mono: () => performance.now(),
    wall: () => Date.now(),

    /** @param {string} file */
    async stat(file) {
      const info = await stat(file);
      return { size: info.size, ino: info.ino };
    },

    /**
     * @param {string} file
     * @param {number} start
     * @param {number} length
     */
    async read(file, start, length) {
      const handle = await open(file, "r");
      try {
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(buffer, 0, length, start);
        return buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    },

    // EPERM means the process exists and belongs to someone else.
    /** @param {number} pid */
    alive(pid) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return /** @type {MaybeErrno} */ (error)?.code === "EPERM";
      }
    },

    /**
     * Makes this server's own part of the claims directory. Returns its path, or null when it cannot
     * be used: then no command gets a kill limit. The parts of other servers are never touched:
     * nothing here can tell whether a server, or a guard of one of its commands, is still alive.
     * @param {string} space
     */
    async prepareClaims(space) {
      const dir = join(claims, space);
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        return dir;
      } catch {
        return null;
      }
    },

    // A claim is two files next to each other: <claim>.pid, made by the guard, and <claim>.stop,
    // made here to tell that guard to stop its command.

    /**
     * The pid a guard wrote when it made the claim, as text; null when nobody has made it (yet).
     * @param {string} claim
     */
    async readClaim(claim) {
      try {
        return (await readFile(`${claim}.pid`, "utf8")).trim();
      } catch (error) {
        if (/** @type {MaybeErrno} */ (error)?.code === "ENOENT") return null;
        throw error;
      }
    },

    /**
     * Tells the guard that made the claim to stop its command. Fails when the claim does not exist.
     * @param {string} claim
     */
    async requestStop(claim) {
      await stat(`${claim}.pid`);
      await writeFile(`${claim}.stop`, "");
    },

    /**
     * Takes a stop back, in case the guard has not seen it yet.
     * @param {string} claim
     */
    async cancelStop(claim) {
      await rm(`${claim}.stop`, { force: true });
    },

    /**
     * Removes a claim that is not needed any more; its guard, if still there, leaves. The stop goes
     * first, so that removing a claim never stops anything; both files are tried in any case.
     * @param {string} claim
     */
    async dropClaim(claim) {
      const stop = await rm(`${claim}.stop`, { force: true }).then(
        () => null,
        (error) => error,
      );
      await rm(`${claim}.pid`, { force: true });
      if (stop) throw stop;
    },

    /**
     * Something the person running the server should see, whether or not there is a log file.
     * @param {string} text
     */
    warn(text) {
      console.warn(text);
    },

    /**
     * @param {Record<string, unknown>} entry
     * @returns {Promise<void>} settles when the entry is written or given up; never rejects
     */
    log(entry) {
      if (!logFile) return Promise.resolve();
      logReady ??= mkdir(dirname(logFile), { recursive: true }).catch(() => {});
      return logReady
        .then(() => appendFile(logFile, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`))
        .catch((error) => {
          if (logFailed) return;
          logFailed = true;
          const code = /** @type {MaybeErrno} */ (error)?.code ?? String(error);
          console.warn(`[watchdog] cannot write the log file ${logFile} (${code}); later failures are not reported`);
        });
    },
  };
}
