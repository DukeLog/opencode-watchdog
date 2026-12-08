// @ts-check
// Real processes for tests. Every process is killed when its test ends, however the test ends, and
// every wait has a deadline: a guard that misbehaves fails a test with a message, it does not hang
// the run.

import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename } from "node:path";

/** @typedef {{ code: number | null, signal: NodeJS.Signals | null }} Exit */
/** @typedef {{ pid: number, detached: boolean, exited: Promise<Exit> }} Job */
/** The part of a node:test context used here. @typedef {{ after(fn: () => void): void }} Scope */

const TIMED_OUT = Symbol("timed out");

/** How long a process that is expected to end may take, unless a test says otherwise. */
export const EXIT_DEADLINE = 10_000;

/** Looking at processes with `ps`: how long it may take before it is killed and counts as failed. */
export const inspection = { deadline: 5000 };

// Processes that may still run. Killed by their test's cleanup, and at the latest when this process
// exits: a test that times out must not leave anything behind either.
/** @type {Set<Job>} */
const live = new Set();
process.on("exit", () => {
  for (const job of live) kill(job);
});

/**
 * A detached process leads a group of its own, and the whole group goes. Any other process is in the
 * group of this test process: only the process itself is killed, never that group.
 * @param {Job} job
 */
function kill(job) {
  live.delete(job);
  if (!job.pid) return;
  try {
    process.kill(job.detached ? -job.pid : job.pid, "SIGKILL");
  } catch {
    // already gone
  }
}

/**
 * The shells among the candidates that are installed, each executable once: /bin/zsh and
 * /usr/bin/zsh are often one file. bash and zsh called as sh behave as sh, so under that name they
 * count as a shell of their own.
 * @param {string[]} candidates
 */
export function installedShells(candidates) {
  const seen = new Set();
  const shells = [];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const real = realpathSync(path);
    const key = basename(path) === "sh" && /bash|zsh/.test(basename(real)) ? `${real} as sh` : real;
    if (seen.has(key)) continue;
    seen.add(key);
    shells.push(path);
  }
  return shells;
}

/**
 * Registers a process: its end, and its cleanup with the test, right away.
 * @param {Scope} t
 * @param {import("node:child_process").ChildProcess} child
 * @param {boolean} detached
 * @returns {Job}
 */
function track(t, child, detached) {
  /** @type {Promise<Exit>} */
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  // A process that cannot be started is reported by spawned(); nobody may be waiting on this.
  exited.catch(() => {});
  const job = { pid: child.pid ?? 0, detached, exited };
  live.add(job);
  t.after(() => kill(job));
  return job;
}

/**
 * @param {import("node:child_process").ChildProcess} child
 * @returns {Promise<void>}
 */
function spawned(child) {
  return new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
}

/**
 * Starts `<shell> -c <command>` the way OpenCode does: as the leader of its own process group, or
 * (detached: false) in the group of this test process. Resolves once the process runs.
 * @param {Scope} t
 * @param {string} shell
 * @param {string} command
 * @param {{ env?: NodeJS.ProcessEnv, detached?: boolean }} [options]
 */
export async function start(t, shell, command, { env = process.env, detached = true } = {}) {
  const child = spawn(shell, ["-c", command], { detached, stdio: "ignore", env });
  const job = track(t, child, detached);
  await spawned(child);
  return job;
}

/**
 * Runs a command to its end, as the leader of its own group: { code, signal, stdout }. The end is
 * when its output is closed too, so anything left holding the output holds this up.
 * @param {Scope} t
 * @param {string} shell
 * @param {string} command
 * @param {{ env?: NodeJS.ProcessEnv, ms?: number }} [options]
 * @returns {Promise<Exit & { stdout: string }>}
 */
export async function run(t, shell, command, { env = process.env, ms = EXIT_DEADLINE } = {}) {
  const child = spawn(shell, ["-c", command], { detached: true, stdio: ["ignore", "pipe", "ignore"], env });
  const job = track(t, child, true);
  let stdout = "";
  child.stdout?.on("data", (chunk) => (stdout += chunk));
  /** @type {Promise<Exit & { stdout: string }>} */
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stdout }));
  });
  const end = await race(closed, ms);
  if (end !== TIMED_OUT) return end;
  throw new Error(`${shell} -c ${JSON.stringify(command)} did not finish within ${ms} ms\n${await processes(job.pid)}`);
}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @returns {Promise<T | typeof TIMED_OUT>}
 */
async function race(promise, ms) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<typeof TIMED_OUT>} */
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How a process ended. Fails, with the processes of its group, when it is still running at the deadline.
 * @param {Job} job
 * @param {string} what
 * @param {number} [ms]
 */
export async function exitOf(job, what, ms = EXIT_DEADLINE) {
  const end = await race(job.exited, ms);
  if (end !== TIMED_OUT) return end;
  throw new Error(`${what}: pid ${job.pid} is still running after ${ms} ms\n${await processes(job.pid)}`);
}

/**
 * How a process ended, or "running" if it has not. For messages of failed checks.
 * @param {Job} job
 */
export async function ended(job) {
  const end = await race(job.exited, 200);
  return end === TIMED_OUT ? "running" : end;
}

/**
 * Lines of `ps`: pid, ppid, pgid and command line of every process. Rejects when ps fails, and when
 * it has not answered by the deadline: then it is killed with everything it started, and its output
 * is let go, so nothing of it can hold up the test. Found on the PATH of the moment.
 * @returns {Promise<string[]>}
 */
function ps() {
  const { deadline } = inspection;
  const child = spawn("ps", ["-A", "-o", "pid=,ppid=,pgid=,args="], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, LC_ALL: "C" },
  });
  /** @type {Job} */
  const job = { pid: child.pid ?? 0, detached: true, exited: Promise.resolve({ code: null, signal: null }) };
  live.add(job);
  let stdout = "";
  child.stdout?.on("data", (chunk) => (stdout += chunk));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      kill(job);
      child.stdout?.destroy();
      reject(new Error(`ps did not answer within ${deadline} ms`));
    }, deadline);
    const done = () => {
      clearTimeout(timer);
      live.delete(job);
    };
    child.once("error", (error) => {
      done();
      reject(error);
    });
    child.once("close", (code, signal) => {
      done();
      if (code === 0) resolve(stdout.split("\n").filter(Boolean));
      else reject(new Error(`ps failed: ${signal ?? `exit code ${code}`}`));
    });
  });
}

/** @param {string} line */
const fields = (line) => line.trim().split(/\s+/);

/**
 * Pids of the processes in a process group.
 * @param {number} pgid
 */
export async function group(pgid) {
  return (await ps()).filter((line) => Number(fields(line)[2]) === pgid).map((line) => Number(fields(line)[0]));
}

/**
 * The processes of some groups, as text, for messages of failed checks.
 * @param {number[]} pgids
 */
export async function processes(...pgids) {
  try {
    const lines = (await ps()).filter((line) => pgids.includes(Number(fields(line)[2])));
    return `processes in group ${pgids.join(", ")}:\n${lines.map((line) => line.slice(0, 150)).join("\n") || "(none)"}`;
  } catch (error) {
    return `processes in group ${pgids.join(", ")}: ps failed: ${error}`;
  }
}

/**
 * Polls until check() holds: true, or false at the deadline.
 * @param {() => unknown} check
 * @param {number} [ms]
 */
export async function until(check, ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await pause(50);
  }
  return false;
}

/** @param {number} ms */
export const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
