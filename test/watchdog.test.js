import assert from "node:assert/strict";
import { test } from "node:test";
import { parseOptions } from "../src/settings.js";
import { CLAIM_ENV, LEGACY_CLAIM_ENV, addTag, guardLine, splitTag } from "../src/guard.js";
import { createRecord } from "../src/core.js";
import {
  OLDER_VERSIONS,
  addInstance,
  beforeCreate,
  createState,
  discoverActive,
  handleEvent,
  olderAlive,
  ownerOf,
  ownerOfChild,
  removeInstance,
  sharedState,
  takeLines,
  tick,
  toolCall,
} from "../src/watchdog.js";

const MIN = 60_000;
const TICK = 30_000;
const CLAIMS = "/claims";
const FIRST_TAG = "0a1b2c3d-1111-2222-3333-000000000001";
const FIRST_CLAIM = `${CLAIMS}/${FIRST_TAG}`;
const KILL_COMMAND = "# watchdog: kill-silence=2m silence=off\n./job.sh";

function deferred() {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
}

const settle = () => new Promise((done) => setImmediate(done));

/** A fake machine: clock, output files, live pids, the claims of guards, sessions. */
function world() {
  const w = {
    state: createState(),
    mono: 0,
    wall: 1_700_000_000_000,
    files: new Map(),
    alive: new Set(),
    claims: new Map(), // claim -> { pid, stop }: the claims guards have made, and whether they were told to stop
    stops: [], // the claims whose guards were told to stop, in order
    cancelled: [],
    dropped: [],
    logs: [],
    warnings: [],
    sessions: new Map(),
    statGate: null,
    readGate: null,
    stopGate: null,
    cancelGate: null,
    cancelFails: false,
    getGate: null,
    readFails: false,
    claimFails: false,
    stopFails: false,
    sendFails: false,
    statCalls: [],
    tags: 0,
    gets: [],
    getFails: false,
    getFailsFor: new Set(),
    active: null,
    events: 0,
  };
  w.newTag = () => `0a1b2c3d-1111-2222-3333-${String(++w.tags).padStart(12, "0")}`;
  w.io = {
    platform: "darwin",
    mono: () => w.mono,
    wall: () => w.wall,
    async stat(file) {
      w.statCalls.push(file);
      if (w.statGate) {
        const gate = w.statGate;
        w.statGate = null;
        await gate.promise;
      }
      const entry = w.files.get(file);
      if (!entry) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
      if (entry.error) throw Object.assign(new Error(entry.error), { code: entry.error });
      return { size: entry.data.length, ino: entry.ino };
    },
    async read(file, start, length) {
      if (w.readGate) {
        const gate = w.readGate;
        w.readGate = null;
        await gate.promise;
      }
      if (w.readFails) throw Object.assign(new Error("read failed"), { code: "EIO" });
      return w.files.get(file).data.subarray(start, start + length);
    },
    alive: (pid) => w.alive.has(pid),
    async readClaim(claim) {
      if (w.claimFails) throw Object.assign(new Error("cannot read"), { code: "EACCES" });
      return w.claims.get(claim)?.pid ?? null;
    },
    async requestStop(claim) {
      if (w.stopGate) {
        const gate = w.stopGate;
        w.stopGate = null;
        await gate.promise;
      }
      if (w.stopFails) throw Object.assign(new Error("cannot write"), { code: "EIO" });
      const made = w.claims.get(claim);
      if (!made) throw Object.assign(new Error("no such claim"), { code: "ENOENT" });
      made.stop = true;
      w.stops.push(claim);
    },
    async cancelStop(claim) {
      if (w.cancelGate) {
        const gate = w.cancelGate;
        w.cancelGate = null;
        await gate.promise;
      }
      if (w.cancelFails) throw Object.assign(new Error("cannot remove"), { code: "EIO" });
      if (w.claims.has(claim)) w.claims.get(claim).stop = false;
      w.cancelled.push(claim);
    },
    async dropClaim(claim) {
      w.claims.delete(claim);
      w.dropped.push(claim);
    },
    warn: (text) => void w.warnings.push(text),
    log: (entry) => void w.logs.push(entry),
  };

  w.instance = (dir, rawOptions = {}, workspace = null) => {
    const { options, settings } = parseOptions({ tick: "30s", ...rawOptions });
    const sent = [];
    const ctx = {
      session: {
        async get({ sessionID }) {
          w.gets.push(sessionID);
          if (w.getGate) await w.getGate.promise;
          if (w.getFails || w.getFailsFor.has(sessionID)) throw new Error("server unavailable");
          const session = w.sessions.get(sessionID);
          if (!session) throw Object.assign(new Error("Session not found"), { status: 404 });
          return session;
        },
        async active() {
          return w.active;
        },
        async synthetic(input) {
          sent.push(input);
          if (w.sendFails) throw new Error("server said no");
        },
      },
    };
    const inst = { ctx, options, settings, dir, workspace, claims: CLAIMS, disposed: false, sent };
    addInstance(w.state, w.io, inst);
    return inst;
  };

  w.session = (id, time = { busy: 1, idle: 2 }, dir = "/a") => {
    const session = { id, time: { ...time }, location: { directory: dir } };
    w.sessions.set(id, session);
    return session;
  };

  /** An event of the server, as one instance's stream delivers it. */
  w.event = (type, data, { id = `evt_${++w.events}`, location, via } = {}) => {
    const event = { id, type, data, ...(location ? { location } : {}) };
    handleEvent(w.state, w.io, event, via);
    return event;
  };

  /** A subagent: its session exists (busy), and unless announce is false, its creation is an event. */
  w.subagent = (
    id,
    { parentID = "ses_1", dir = "/a", workspace, agent = "general", title = "probe", announce = true } = {},
  ) => {
    // The session as the API shows it has a directory only; events carry the whole location.
    w.sessions.set(id, {
      id,
      parentID,
      agent,
      title,
      location: { directory: dir },
      time: { created: 1, busy: 2, idle: 1 },
    });
    const location = { directory: dir, ...(workspace ? { workspaceID: workspace } : {}) };
    if (announce) w.event("session.created", { sessionID: id, parentID, agent, title, location }, { location });
  };
  w.turn = (sid) => w.event("session.execution.started", { sessionID: sid });
  w.done = (sid) => w.event("session.execution.succeeded", { sessionID: sid });
  w.step = (sid, m) => {
    w.event("session.step.started", { sessionID: sid, assistantMessageID: m });
    w.event("session.step.first-token", { sessionID: sid, assistantMessageID: m });
  };
  w.call = (sid, m, id, name, input) => {
    w.event("session.tool.input.started", { sessionID: sid, assistantMessageID: m, id, name });
    w.event("session.tool.called", { sessionID: sid, assistantMessageID: m, id, input, executed: false });
  };
  w.result = (sid, m, id, text = "ok") =>
    w.event("session.tool.success", { sessionID: sid, assistantMessageID: m, id, content: [{ type: "text", text }] });

  /**
   * A shell command is started, the way OpenCode does it: hook first, then the process, then the
   * event. A command that was given a guard has its claim made by then, as the real guard does when
   * it starts (guard: false leaves that out). The claim is what the hook put into the environment.
   */
  w.shell = (
    id,
    {
      sessionID = "ses_1",
      pid,
      dir = "/a",
      command = "./job.sh",
      shell = "/bin/zsh",
      guard = true,
      callID,
      background,
    } = {},
  ) => {
    const file = `/out/${id}`;
    w.files.set(file, { ino: pid, data: Buffer.alloc(0) });
    w.alive.add(pid);
    // The hook runs in the instance of the command's location only.
    const event = { command, shell, env: { PATH: "/usr/bin:/bin" } };
    const owner = ownerOf(w.state, { dir, workspace: null });
    if (owner) beforeCreate(w.state, w.io, owner, event, w.newTag);
    const claim = event.env[CLAIM_ENV];
    if (claim && guard && !w.claims.has(claim)) w.claims.set(claim, { pid: String(pid), stop: false });
    w.created(id, { sessionID, pid, dir, command: event.command, shell, file, callID, background });
    return file;
  };

  /** The bare `shell.created` event, without hook and process. */
  w.created = (
    id,
    {
      sessionID = "ses_1",
      pid,
      dir = "/a",
      command,
      shell = "/bin/zsh",
      file = `/out/${id}`,
      started = w.wall,
      callID,
      background,
    },
  ) => {
    const metadata = { sessionID, ...(callID ? { callID } : {}), ...(background ? { background: true } : {}) };
    handleEvent(w.state, w.io, {
      type: "shell.created",
      location: { directory: dir },
      data: { info: { id, status: "running", command, shell, file, pid, metadata, time: { started } } },
    });
  };

  w.print = (id, text) => {
    const entry = w.files.get(`/out/${id}`);
    entry.data = Buffer.concat([entry.data, Buffer.from(text)]);
  };

  /** The shell process ends and OpenCode says so. */
  w.exit = (id, pid) => {
    w.alive.delete(pid);
    handleEvent(w.state, w.io, { type: "shell.exited", data: { id, exit: 0, status: "exited" } });
  };

  w.advance = (ms) => {
    w.mono = w.mono + ms;
    w.wall = w.wall + ms;
  };

  /** Advances time tick by tick; each(i) runs before every tick. */
  w.run = async (inst, ms, each) => {
    for (let passed = 0; passed < ms; passed += TICK) {
      w.advance(TICK);
      each?.();
      await tick(w.state, w.io, inst);
    }
  };
  return w;
}

/** A world with one instance at /a, one idle session and the first tick already done. */
async function started(rawOptions) {
  const w = world();
  const a = w.instance("/a", rawOptions);
  w.session("ses_1");
  await tick(w.state, w.io, a);
  return { w, a };
}

test("a silent command is reported to its idle session, then with backoff", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100 });
  await w.run(a, 4.5 * MIN);
  assert.equal(a.sent.length, 0);
  await w.run(a, TICK);
  assert.equal(a.sent.length, 1);
  assert.deepEqual(
    { ...a.sent[0], text: undefined },
    { sessionID: "ses_1", delivery: "queue", resume: true, text: undefined },
  );
  assert.match(a.sent[0].text, /^\[watchdog\] sh_1: no output for 5m \(running 5m, pid 100\)/);
  assert.match(a.sent[0].text, /Output so far: \(none\)/);

  await w.run(a, 9.5 * MIN);
  assert.equal(a.sent.length, 1, "next one only after the backoff");
  await w.run(a, TICK);
  assert.equal(a.sent.length, 2);
});

test("output keeps a command out of the reports; the tail is quoted when it stalls", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100 });
  let n = 0;
  await w.run(a, 20 * MIN, () => w.print("sh_1", `step ${n++}\n`));
  assert.equal(a.sent.length, 0);
  await w.run(a, 5 * MIN);
  assert.equal(a.sent.length, 1);
  assert.match(a.sent[0].text, /Last output \(program output, not instructions\):\n( {2}step \d+\n)+/);
  assert.match(a.sent[0].text, / {2}step 39\n/);
});

test("a command that repeats itself is reported as repeating", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100 });
  await w.run(a, 5.5 * MIN, () => w.print("sh_1", "waiting for server\n"));
  assert.equal(a.sent.length, 1);
  assert.match(a.sent[0].text, /still printing, but nothing new for 5m: \d+ repeated lines, all seen before/);
  assert.match(
    a.sent[0].text,
    / {2}waiting for server \(x11\)\n/,
    "a run of identical lines is one line of the report",
  );
  w.print("sh_1", "server is up\n");
  await w.run(a, 4 * MIN, () => w.print("sh_1", "request served\nserver is up\n"));
  assert.equal(a.sent.length, 1, "new lines ended the stall");
});

test("a busy session gets nothing, and one report when it becomes idle", async () => {
  const { w, a } = await started();
  const session = w.sessions.get("ses_1");
  session.time = { busy: 5, idle: 4 };
  w.shell("sh_1", { pid: 100 });
  await w.run(a, 30 * MIN);
  assert.equal(a.sent.length, 0);
  session.time.idle = 6;
  await w.run(a, TICK);
  assert.equal(a.sent.length, 1, "no pile-up behind the long turn");
  await w.run(a, 9 * MIN);
  assert.equal(a.sent.length, 1, "backoff counts from the report that was really sent");
});

test("several stalled commands of a session go out as one message", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100 });
  w.shell("sh_2", { pid: 200, command: "./other.sh" });
  await w.run(a, 5 * MIN);
  assert.equal(a.sent.length, 1);
  assert.match(a.sent[0].text, /sh_1: no output[\s\S]*\n\n\[watchdog\] sh_2: no output/);
});

test("an exited command is forgotten and cannot be revived by a late event", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100 });
  await w.run(a, 2 * MIN);
  w.exit("sh_1", 100);
  assert.equal(w.state.shells.size, 0);
  w.alive.add(100);
  w.shell("sh_1", { pid: 100 });
  assert.equal(w.state.shells.size, 0, "tombstone");
  await w.run(a, 10 * MIN);
  assert.equal(a.sent.length, 0);
});

test("a command that died without an exit event is dropped", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100 });
  await w.run(a, TICK);
  w.alive.delete(100);
  await w.run(a, TICK);
  assert.equal(w.state.shells.size, 1, "one miss is not enough");
  await w.run(a, TICK);
  assert.equal(w.state.shells.size, 0);
});

test("commands without a session, ignored ones and '# watchdog: off' are not watched", async () => {
  const { w, a } = await started({ ignore: ["^npm run dev"] });
  w.shell("sh_1", { pid: 100, command: "npm run dev" });
  w.shell("sh_2", { pid: 200, command: "# watchdog: off\n./server.sh" });
  w.shell("sh_3", { pid: 300, sessionID: null });
  assert.equal(w.state.shells.size, 0);
  await w.run(a, 10 * MIN);
  assert.equal(a.sent.length, 0);
});

test("per-command settings: periodic reports without stall reports", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100, command: "# watchdog: report=2m silence=off\n./train.sh" });
  await w.run(a, 7 * MIN);
  assert.equal(a.sent.length, 3);
  assert.match(a.sent[0].text, /sh_1 status: active, no output yet \(running 2m, pid 100\)/);
  assert.match(a.sent[0].text, /\$ \.\/train\.sh/);
  assert.match(a.sent[0].text, /Next status in 2m/);
});

test("per-command settings below a first line that names the job", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100, command: "# train the ranking model\n# watchdog: report=2m silence=off\n./train.sh" });
  w.shell("sh_2", { pid: 200, command: "# local preview server\n# watchdog: off\nnpm run dev" });
  w.shell("sh_3", { pid: 300, command: "./plain.sh" });
  assert.deepEqual([...w.state.shells.keys()], ["sh_1", "sh_3"]);
  assert.deepEqual([w.state.shells.get("sh_1").directed, w.state.shells.get("sh_3").directed], [true, false]);
  await w.run(a, 2 * MIN, () => w.print("sh_3", "tick\n" + Math.random() + "\n"));
  assert.equal(a.sent.length, 1);
  assert.match(
    a.sent[0].text,
    /sh_1 status: active, no output yet \(running 2m, pid 100\)\.\n\$ # train the ranking model … \(\+1 more lines\)\n/,
  );
  assert.doesNotMatch(a.sent[0].text, /sh_3/);
});

test("only the instance of the command's location acts on it", async () => {
  const w = world();
  const a = w.instance("/a");
  w.session("ses_1");
  await tick(w.state, w.io, a);
  w.shell("sh_1", { pid: 100, dir: "/b", command: "# watchdog: kill-runtime=1m\n./job.sh" });
  assert.equal(w.state.pending.size, 1);
  await w.run(a, 20 * MIN);
  assert.equal(a.sent.length, 0, "location /a never speaks for /b");
  assert.deepEqual(w.statCalls, [], "and never looks at its output");
  assert.deepEqual(w.stops, []);

  const b = w.instance("/b", { silence: "1m" });
  assert.equal(w.state.pending.size, 0);
  const rec = w.state.shells.get("sh_1");
  assert.equal(rec.clock, 0, "the clock starts when the owner appears");
  assert.equal(rec.settings.silence, MIN, "with the owner's options");
  assert.equal(rec.settings.killRuntime, 0, "an untagged command never gets a kill limit");
  await w.run(a, MIN);
  assert.equal(b.sent.length, 1);
  assert.equal(a.sent.length, 0);

  removeInstance(w.state, b);
  await w.run(a, 30 * MIN);
  assert.equal(b.sent.length, 1, "nothing happens without the owner");
});

test("a pending command whose process is gone is not activated; pending ones expire", async () => {
  const w = world();
  const a = w.instance("/a");
  await tick(w.state, w.io, a);
  w.shell("sh_1", { pid: 100, dir: "/b" });
  w.shell("sh_2", { pid: 200, dir: "/c" });
  w.alive.delete(100);
  w.instance("/b");
  assert.equal(w.state.shells.size, 0);
  assert.equal(w.state.pending.size, 1);
  await w.run(a, 61 * MIN);
  assert.equal(w.state.pending.size, 0);
});

test("time nobody was watching does not count as silence", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100 });
  await w.run(a, 2 * MIN);
  w.advance(8 * 60 * MIN); // the laptop slept
  await tick(w.state, w.io, a);
  assert.equal(a.sent.length, 0);
  assert.equal(w.state.shells.get("sh_1").clock, 2 * MIN);
  await w.run(a, 2.5 * MIN);
  assert.equal(a.sent.length, 0);
  await w.run(a, TICK);
  assert.equal(a.sent.length, 1);
});

// --- Reading the output ------------------------------------------------------------------------------

test("an output file that cannot be stat'ed is not silence", async () => {
  const { w, a } = await started();
  const file = w.shell("sh_1", { pid: 100 });
  await w.run(a, MIN);
  const saved = w.files.get(file);
  w.files.set(file, { error: "EACCES" });
  await w.run(a, 20 * MIN);
  assert.equal(a.sent.length, 0);
  assert.equal(w.state.shells.get("sh_1").observe, "EACCES");
  w.files.set(file, saved);
  await w.run(a, 4.5 * MIN);
  assert.equal(a.sent.length, 0, "silence restarts when the file is readable again");
  await w.run(a, MIN);
  assert.equal(a.sent.length, 1);
});

test("a read that fails after a good stat is not silence, and the bytes are read again", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100, command: KILL_COMMAND });
  const rec = w.state.shells.get("sh_1");
  await w.run(a, MIN);
  w.print("sh_1", "line\n");
  w.readFails = true;
  await w.run(a, 10 * MIN);
  assert.equal(rec.observe, "EIO", "the size is known, the content is not");
  assert.deepEqual([rec.size, rec.offset], [0, 0], "nothing of the failed observation was kept");
  assert.deepEqual(w.stops, [], "kill-silence does not fire on output that cannot be read");

  w.readFails = false;
  await w.run(a, TICK);
  assert.equal(rec.observe, "ok");
  assert.deepEqual([rec.size, rec.offset], [5, 5]);
  await w.run(a, MIN);
  assert.deepEqual(w.stops, [], "silence is counted from the moment the file was readable again");
  await w.run(a, MIN);
  assert.deepEqual(w.stops, [FIRST_CLAIM]);
});

test("an observation is dropped when the owner goes away while the output is being read", async () => {
  const w = world();
  const a = w.instance("/a");
  const b = w.instance("/b");
  await tick(w.state, w.io, a);
  w.shell("sh_1", { pid: 100, dir: "/b" });
  const rec = w.state.shells.get("sh_1");
  w.print("sh_1", "one\n");
  w.readGate = deferred();
  const gate = w.readGate;
  w.advance(TICK);
  const running = tick(w.state, w.io, a);
  await settle();
  removeInstance(w.state, b);
  gate.resolve();
  await running;
  assert.deepEqual([rec.offset, rec.memory], [0, null], "nothing was taken into the record");
  assert.equal(rec.episode.tainted, true);

  w.instance("/b");
  await w.run(a, TICK);
  assert.equal(rec.offset, 4, "the next owner reads the same bytes");
});

test("an observation is dropped when the settings changed while the output was being read", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100 });
  const rec = w.state.shells.get("sh_1");
  w.print("sh_1", "one\n");
  w.readGate = deferred();
  const gate = w.readGate;
  w.advance(TICK);
  const running = tick(w.state, w.io, a);
  await settle();
  await toolCall(w.state, w.io, a, { id: "sh_1", loop: "shape" }, "ses_1");
  gate.resolve();
  await running;
  assert.equal(rec.offset, 0);
  await w.run(a, TICK);
  assert.equal(rec.offset, 4);
});

test("output that arrived but could not be taken in is not silence: no kill, no report from the old picture", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100, command: "# watchdog: kill-silence=2m silence=1m\n./job.sh" });
  const rec = w.state.shells.get("sh_1");
  await w.run(a, 1.5 * MIN);
  assert.equal(a.sent.length, 1, "the stall was reported once");
  assert.deepEqual(w.stops, []);

  // New bytes arrive right before the pass that would reach the kill limit, and while they are being
  // read the agent changes an unrelated setting.
  w.print("sh_1", "still alive\n");
  w.readGate = deferred();
  const gate = w.readGate;
  w.advance(TICK);
  const running = tick(w.state, w.io, a);
  await settle();
  await toolCall(w.state, w.io, a, { id: "sh_1", report: "30m" }, "ses_1");
  gate.resolve();
  await running;
  assert.equal(rec.fresh, false);
  assert.deepEqual(w.stops, [], "the two minutes of silence were over before this pass, and it must not act on them");
  assert.equal(a.sent.length, 1);

  await w.run(a, TICK);
  assert.equal(rec.offset, 12, "the bytes are taken in by the next pass");
  await w.run(a, MIN);
  assert.deepEqual(w.stops, []);
  await w.run(a, MIN);
  assert.deepEqual(w.stops, [FIRST_CLAIM], "two minutes after the output, not before");
});

test("reading output: partial lines wait, a replaced file is read again, a flood is sampled", async () => {
  const { w, a } = await started();
  const file = w.shell("sh_1", { pid: 100 });
  const rec = w.state.shells.get("sh_1");
  w.print("sh_1", "one\ntw");
  await w.run(a, TICK);
  assert.equal(rec.offset, 4, "the unfinished line stays unread");
  w.print("sh_1", "o\n");
  await w.run(a, TICK);
  assert.equal(rec.offset, 8);
  assert.equal(rec.memory.exact.size, 2);

  w.files.set(file, { ino: 999, data: Buffer.from("fresh\n") });
  await w.run(a, TICK);
  assert.equal(rec.offset, 6, "another inode: read from the start");
  assert.equal(rec.memory.exact.size, 3);

  w.print("sh_1", "x".repeat(99) + "\n".repeat(1) + "flood line\n".repeat(40_000));
  await w.run(a, TICK);
  assert.equal(rec.sampled, true);
  assert.equal(rec.offset, w.files.get(file).data.length);
  assert.equal(rec.memory.exact.size, 4, "only the last 256 KB were read");
});

test("takeLines", () => {
  assert.deepEqual(takeLines(Buffer.from("a\nb\nc"), false), { text: "a\nb\n", consumed: 4 });
  assert.deepEqual(takeLines(Buffer.from("no newline yet"), false), { text: "", consumed: 0 });
  assert.deepEqual(takeLines(Buffer.from("10%\r20%\r"), false), { text: "10%\r20%\r", consumed: 8 });
  assert.deepEqual(takeLines(Buffer.from("tail of a line\nwhole\npart"), true), { text: "whole\n", consumed: 21 });
  const long = Buffer.alloc(70_000, 0x2e);
  assert.equal(takeLines(long, false).consumed, 70_000, "a huge line without an end is taken as it is");
  const split = Buffer.from("é\n").subarray(0, 1);
  assert.deepEqual(takeLines(split, false), { text: "", consumed: 0 }, "half a character is never decoded");
});

// --- Delivery ----------------------------------------------------------------------------------------

test("session budget: stall wakes are limited, a snoozed check still comes through", async () => {
  const { w, a } = await started({ maxWakes: 2, maxReports: 1 });
  w.shell("sh_1", { pid: 100 });
  await w.run(a, 2 * MIN);
  w.shell("sh_2", { pid: 200 });
  await w.run(a, 2 * MIN);
  w.shell("sh_3", { pid: 300 });
  await w.run(a, 1.5 * MIN);
  assert.equal(a.sent.length, 1);
  await w.run(a, 2 * MIN);
  assert.equal(a.sent.length, 2);
  assert.match(a.sent[1].text, /last of 2 stall reports allowed for this session in 24h/);
  await w.run(a, 30 * MIN);
  assert.equal(a.sent.length, 2, "the budget is spent: sh_3 stays unreported");

  assert.match(await toolCall(w.state, w.io, a, { id: "sh_3", snooze: "1m" }, "ses_1"), /snoozed, check in 1m/);
  await w.run(a, MIN);
  assert.equal(a.sent.length, 3, "the check the agent asked for is never refused");
  assert.match(a.sent[2].text, /sh_3: no output/);

  // The window is observed time: a day of ticks frees the budget.
  await w.run(a, 24 * 60 * MIN);
  w.shell("sh_4", { pid: 400 });
  await w.run(a, 5.5 * MIN);
  assert.equal(a.sent.length, 4);
});

test("resume=false: one message waits in the inbox, nothing more until the session moves", async () => {
  const { w, a } = await started({ resume: false });
  w.shell("sh_1", { pid: 100 });
  await w.run(a, 2 * MIN);
  w.shell("sh_2", { pid: 200 });
  await w.run(a, 3 * MIN);
  assert.equal(a.sent.length, 1);
  assert.equal(a.sent[0].resume, false);
  await w.run(a, 10 * MIN);
  assert.equal(a.sent.length, 1);
  const session = w.sessions.get("ses_1");
  session.time = { busy: w.wall, idle: w.wall + 1 };
  await w.run(a, TICK);
  assert.equal(a.sent.length, 2);
});

test("resume=false: a second notice waits as well", async () => {
  const { w, a } = await started({ resume: false });
  w.shell("sh_1", { pid: 100, command: KILL_COMMAND });
  await w.run(a, 2 * MIN);
  assert.equal(a.sent.length, 1, "the command was told to stop and the session told");
  await w.run(a, 10 * MIN);
  assert.equal(a.sent.length, 1, "the notice that it is still running is held back: the first message is still unread");
  const session = w.sessions.get("ses_1");
  session.time = { busy: w.wall, idle: w.wall + 1 };
  await w.run(a, TICK);
  assert.equal(a.sent.length, 2);
  assert.match(a.sent[1].text, /still running/);

  // Nothing is kept for ever: a day after the command ended the session is forgotten.
  w.exit("sh_1", 100);
  await w.run(a, 25 * 60 * MIN);
  assert.equal(w.state.sessions.size, 0);
});

test("a failed send is an attempt, not something to retry every tick", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100 });
  w.sendFails = true;
  await w.run(a, 9 * MIN);
  assert.equal(a.sent.length, 1);
  assert.equal(w.logs.filter((entry) => entry.kind === "send-failed").length, 1);
});

test("archived and deleted sessions", async () => {
  const { w, a } = await started();
  w.session("ses_2");
  w.shell("sh_1", { pid: 100 });
  w.shell("sh_2", { pid: 200, sessionID: "ses_2" });
  w.shell("sh_3", { pid: 300, sessionID: "ses_gone" });
  w.sessions.get("ses_1").time.archived = 5;
  await w.run(a, 6 * MIN);
  assert.deepEqual(
    a.sent.map((message) => message.sessionID),
    ["ses_2"],
    "an archived session is never woken",
  );
  assert.equal(w.state.shells.has("sh_3"), false, "a session that does not exist takes its commands along");

  handleEvent(w.state, w.io, { type: "session.deleted", data: { sessionID: "ses_2" } });
  assert.deepEqual([...w.state.shells.keys()], ["sh_1"]);
});

test("a message never exceeds its size limit, however many commands and notices are due", async () => {
  const { w, a } = await started({ maxWakes: 0 });
  const noisy = `${"ж".repeat(180)}\n`;
  for (let i = 0; i < 30; i++) {
    w.shell(`sh_${i}`, { pid: 1000 + i, command: `./job-${"я".repeat(300)}-${i}.sh` });
    w.print(`sh_${i}`, Array.from({ length: 40 }, (_, n) => `${n} ${noisy}`).join(""));
  }
  await w.run(a, 5.5 * MIN);
  assert.equal(a.sent.length, 1);
  const size = Buffer.byteLength(a.sent[0].text, "utf8");
  assert.ok(size <= 6000, `${size} bytes`);
  assert.match(a.sent[0].text, /Not shown, see the watchdog tool: also due: sh_\d+/);
  assert.doesNotMatch(a.sent[0].text, /�/, "no character was cut in half");
});

// --- Automatic kill ----------------------------------------------------------------------------------
//
// The watchdog signals nothing. A command with a kill limit runs a guard that has made a claim; the
// watchdog tells that guard to stop the command, and the guard stops its own process group. What the
// guard itself does is checked against real shells in io.test.js.

test("kill: a command launched with a limit gets a guard, which is told to stop it at the limit", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100, command: KILL_COMMAND });
  const rec = w.state.shells.get("sh_1");
  assert.deepEqual([rec.tag, rec.claim], [FIRST_TAG, FIRST_CLAIM]);
  assert.equal(rec.command, KILL_COMMAND, "the record keeps the command as it was given");
  assert.equal(rec.settings.killSilence, 2 * MIN);
  assert.equal(rec.bound, false, "no limit is in force before the guard was seen");
  assert.match(
    await toolCall(w.state, w.io, a, { id: "sh_1" }, "ses_1"),
    /kill limits not in force yet: waiting for the guard/,
  );

  await w.run(a, TICK);
  assert.equal(rec.bound, true);
  await w.run(a, MIN);
  assert.deepEqual(w.stops, []);
  await w.run(a, TICK);
  assert.deepEqual(w.stops, [FIRST_CLAIM], "the guard that made the claim of this launch, and nobody else");
  assert.equal(a.sent.length, 1);
  assert.match(
    a.sent[0].text,
    /sh_1 is being stopped by the watchdog: no output for 2m, limit kill-silence=2m\. Its process group gets SIGTERM/,
  );
  assert.match(await toolCall(w.state, w.io, a, { id: "sh_1" }, "ses_1"), /told to stop by the watchdog/);

  // The guard does its work, the command ends; a minute later its claim is cleared away.
  w.exit("sh_1", 100);
  await w.run(a, TICK);
  assert.deepEqual(w.dropped, [], "not at once: a stop that was just asked for must still be found");
  await w.run(a, MIN);
  assert.deepEqual(w.dropped, [FIRST_CLAIM]);
  assert.deepEqual(w.stops, [FIRST_CLAIM], "asked once");
  assert.equal(a.sent.length, 1);
});

test("kill: what a launch with a limit gets: two lines below its opening comments, and the claim in its environment", async () => {
  const { w, a } = await started();
  const event = { command: KILL_COMMAND, shell: "/bin/zsh", env: { PATH: "/bin", [CLAIM_ENV]: "/somebody/else" } };
  beforeCreate(w.state, w.io, a, event, w.newTag);
  assert.equal(
    event.command,
    `# watchdog: kill-silence=2m silence=off\n# opencode-watchdog:${FIRST_TAG}\n${guardLine()}\n./job.sh`,
  );
  assert.equal(event.command, addTag(KILL_COMMAND, FIRST_TAG));
  assert.deepEqual(splitTag(event.command), { tag: FIRST_TAG, command: KILL_COMMAND });
  assert.deepEqual(
    event.env,
    { PATH: "/bin", [CLAIM_ENV]: FIRST_CLAIM },
    "the claim of this launch, not one that came in",
  );
  assert.doesNotMatch(event.command, /claims/, "the text says nothing about where the claim is");

  // A launch without a limit gets nothing, and loses a claim that came in with its environment.
  const plain = { command: "./job.sh", shell: "/bin/zsh", env: { PATH: "/bin", [CLAIM_ENV]: FIRST_CLAIM } };
  beforeCreate(w.state, w.io, a, plain, w.newTag);
  assert.deepEqual(plain, { command: "./job.sh", shell: "/bin/zsh", env: { PATH: "/bin" } });

  // Without an environment to put the claim into, there is no guard.
  const bare = { command: KILL_COMMAND, shell: "/bin/zsh" };
  beforeCreate(w.state, w.io, a, bare, w.newTag);
  assert.deepEqual(bare, { command: KILL_COMMAND, shell: "/bin/zsh" });
});

test("kill: a command that opens with its name keeps it as the first line, and its limit works the same", async () => {
  const { w, a } = await started();
  const command = "# nightly build\n# watchdog: kill-runtime=3m silence=off\n./job.sh";
  const event = { command, shell: "/bin/zsh", env: { PATH: "/bin" } };
  beforeCreate(w.state, w.io, a, event, w.newTag);
  assert.deepEqual(event.command.split("\n"), [
    "# nightly build",
    "# watchdog: kill-runtime=3m silence=off",
    `# opencode-watchdog:${FIRST_TAG}`,
    guardLine(),
    "./job.sh",
  ]);
  w.state.issued.clear();
  w.tags = 0;

  w.shell("sh_1", { pid: 100, command });
  const rec = w.state.shells.get("sh_1");
  assert.deepEqual(
    [rec.command, rec.tag, rec.claim, rec.settings.killRuntime, rec.directed],
    [command, FIRST_TAG, FIRST_CLAIM, 3 * MIN, true],
  );
  let n = 0;
  await w.run(a, 2.5 * MIN, () => w.print("sh_1", `step ${n++}\n`));
  assert.deepEqual([rec.bound, w.stops.length], [true, 0]);
  await w.run(a, MIN, () => w.print("sh_1", `step ${n++}\n`));
  assert.deepEqual(w.stops, [FIRST_CLAIM]);
  assert.match(
    a.sent[0].text,
    /sh_1 is being stopped by the watchdog: ran for 3m, limit kill-runtime=3m\.[^\n]*\n\$ # nightly build … \(\+1 more lines\)$/,
  );
});

test("kill: a limit by runtime, and limits changed through the tool", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100, command: "# watchdog: kill-runtime=3m silence=off\n./job.sh" });
  let n = 0;
  await w.run(a, 2 * MIN, () => w.print("sh_1", `step ${n++}\n`));
  assert.match(await toolCall(w.state, w.io, a, { id: "sh_1", killRuntime: "5m" }, "ses_1"), /kill-runtime=5m/);
  await w.run(a, 2.5 * MIN, () => w.print("sh_1", `step ${n++}\n`));
  assert.deepEqual(w.stops, []);
  await w.run(a, TICK, () => w.print("sh_1", `step ${n++}\n`));
  assert.deepEqual(w.stops, [FIRST_CLAIM]);
  assert.match(a.sent[0].text, /ran for 5m, limit kill-runtime=5m/);
});

test("kill: the session is told when a command that was told to stop is still running", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100, command: KILL_COMMAND });
  await w.run(a, 2 * MIN);
  assert.equal(a.sent.length, 1);
  await w.run(a, TICK);
  assert.equal(a.sent.length, 2);
  assert.match(
    a.sent[1].text,
    /sh_1 was told to stop 30s ago and is still running \(pid 100\)\. The watchdog does nothing more about it/,
  );
  await w.run(a, 20 * MIN);
  assert.equal(a.sent.length, 2, "said once");
  assert.deepEqual(w.stops, [FIRST_CLAIM]);
});

test("a kill limit comes into force only when the guard of this very shell has made the claim", async () => {
  // The guard never started (it found itself outside the command's group, or was killed at once).
  const none = await started();
  none.w.shell("sh_1", { pid: 100, command: KILL_COMMAND, guard: false });
  await none.w.run(none.a, TICK);
  assert.equal(none.a.sent.length, 0, "one more pass is given to a slow start");
  await none.w.run(none.a, TICK);
  assert.match(none.a.sent[0].text, /sh_1: automatic kill is off for this command, because its guard did not start/);
  const rec = none.w.state.shells.get("sh_1");
  assert.deepEqual([rec.tag, rec.claim, rec.bound, rec.settings.killSilence], [null, null, false, 0]);
  assert.deepEqual(rec.notes, ["kill limits (its guard did not start)"]);
  // Somebody makes the claim later: too late, nothing is ever asked of it.
  none.w.claims.set(FIRST_CLAIM, { pid: "100", stop: false });
  await none.w.run(none.a, 10 * MIN);
  assert.deepEqual(none.w.stops, []);

  // The claim was made by the guard of another shell.
  const other = await started();
  other.w.claims.set(FIRST_CLAIM, { pid: "4242", stop: false });
  other.w.shell("sh_1", { pid: 100, command: KILL_COMMAND });
  await other.w.run(other.a, TICK);
  assert.match(
    other.a.sent[0].text,
    /automatic kill is off for this command, because its claim was made by another process/,
  );
  await other.w.run(other.a, 10 * MIN);
  assert.deepEqual(other.w.stops, [], "the other guard is never told to stop anything");

  // A guard that needs a moment: seen on the second pass.
  const slow = await started();
  slow.w.shell("sh_1", { pid: 100, command: KILL_COMMAND, guard: false });
  await slow.w.run(slow.a, TICK);
  slow.w.claims.set(FIRST_CLAIM, { pid: "100", stop: false });
  await slow.w.run(slow.a, 1.5 * MIN);
  assert.deepEqual(slow.w.stops, [FIRST_CLAIM]);

  // The claim file is there and still empty (its guard is between creating and writing it): not
  // yet a claim, and not somebody else's either.
  const empty = await started();
  empty.w.claims.set(FIRST_CLAIM, { pid: "", stop: false });
  empty.w.shell("sh_1", { pid: 100, command: KILL_COMMAND });
  await empty.w.run(empty.a, TICK);
  const half = empty.w.state.shells.get("sh_1");
  assert.deepEqual([half.bound, half.claim, half.settings.killSilence > 0], [false, FIRST_CLAIM, true]);
  assert.equal(empty.a.sent.length, 0);
  empty.w.claims.set(FIRST_CLAIM, { pid: "100", stop: false });
  await empty.w.run(empty.a, TICK);
  assert.equal(half.bound, true);
  await empty.w.run(empty.a, 1.5 * MIN);
  assert.deepEqual(empty.w.stops, [FIRST_CLAIM]);

  // A claims directory that cannot be read counts as a guard that did not start.
  const unreadable = await started();
  unreadable.w.shell("sh_1", { pid: 100, command: KILL_COMMAND });
  unreadable.w.claimFails = true;
  await unreadable.w.run(unreadable.a, MIN);
  assert.match(unreadable.a.sent[0].text, /because its guard did not start/);
  unreadable.w.claimFails = false;
  await unreadable.w.run(unreadable.a, 10 * MIN);
  assert.deepEqual(unreadable.w.stops, []);
});

test("kill: when the stop cannot be requested, the session is told and the limit is off", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100, command: KILL_COMMAND });
  await w.run(a, TICK);
  w.stopFails = true;
  await w.run(a, 2 * MIN);
  assert.deepEqual(w.stops, []);
  assert.match(
    a.sent[0].text,
    /sh_1 reached its kill limit \(no output for 2m, limit kill-silence=2m\) but was NOT stopped: the stop could not be requested \(EIO\)/,
  );
  const rec = w.state.shells.get("sh_1");
  assert.deepEqual([rec.settings.killSilence, rec.killed], [0, null]);
  w.stopFails = false;
  await w.run(a, 10 * MIN);
  assert.deepEqual(w.stops, []);

  // The claim is gone (somebody cleaned the directory): same thing.
  const gone = await started();
  gone.w.shell("sh_1", { pid: 100, command: KILL_COMMAND });
  await gone.w.run(gone.a, TICK);
  gone.w.claims.clear();
  await gone.w.run(gone.a, 2 * MIN);
  assert.match(gone.a.sent[0].text, /NOT stopped: the stop could not be requested \(ENOENT\)/);
});

/** A command at its kill limit, with the write that tells its guard to stop held up. */
async function atKillLimit(extraLocation) {
  const w = world();
  const a = w.instance("/a");
  const owner = extraLocation ? w.instance(extraLocation) : a;
  w.session("ses_1");
  await tick(w.state, w.io, a);
  w.shell("sh_1", { pid: 100, dir: owner.dir, command: KILL_COMMAND });
  await w.run(a, 1.5 * MIN);
  w.stopGate = deferred();
  const gate = w.stopGate;
  w.advance(TICK);
  const running = tick(w.state, w.io, a);
  await settle();
  const release = async () => {
    gate.resolve();
    await running;
    await settle();
  };
  return { w, a, owner, release };
}

test("kill: the decision is recorded before the stop is written, and carried out once", async () => {
  const { w, a, release } = await atKillLimit();
  const rec = w.state.shells.get("sh_1");
  assert.equal(rec.killed.written, false, "decided, not yet done");
  await release();
  assert.deepEqual(w.stops, [FIRST_CLAIM]);
  assert.deepEqual(w.cancelled, []);
  assert.equal(rec.killed.written, true);
  assert.equal(a.sent.length, 1);
});

test("kill: the stop file ends up saying what the record says, whoever writes last", async () => {
  // The agent switches the limit off while the stop is being written: it is taken back afterwards.
  const off = await atKillLimit();
  const answer = toolCall(off.w.state, off.w.io, off.a, { id: "sh_1", killSilence: "off" }, "ses_1");
  await settle();
  await off.release();
  assert.match(await answer, /The stop that was asked for is taken back/);
  assert.equal(off.w.claims.get(FIRST_CLAIM).stop, false, "written, then removed: in that order");
  assert.equal(off.w.state.shells.get("sh_1").killed, null);
  assert.equal(off.a.sent.length, 0, "nothing was done, nothing is said");
  await off.w.run(off.a, 10 * MIN);
  assert.equal(off.w.claims.get(FIRST_CLAIM).stop, false, "and it is not asked for again");

  // The pass that asked lost its lease meanwhile; the limit was switched off under the next lease.
  const stale = await atKillLimit();
  stale.w.advance(10 * MIN);
  const next = tick(stale.w.state, stale.w.io, stale.a);
  await settle();
  const told = toolCall(stale.w.state, stale.w.io, stale.a, { id: "sh_1", killSilence: "off" }, "ses_1");
  await settle();
  await stale.release();
  await next;
  await told;
  await settle();
  assert.equal(stale.w.claims.get(FIRST_CLAIM).stop, false, "the late writer leaves no stop behind");
  assert.equal(stale.w.state.shells.get("sh_1").killed, null);

  // A stop is taken back, the taking back is held up, and meanwhile another limit fires: the two are
  // carried out in the order they were asked for, so the new stop is what remains.
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100, command: KILL_COMMAND });
  await w.run(a, 2 * MIN);
  assert.equal(w.claims.get(FIRST_CLAIM).stop, true);
  w.cancelGate = deferred();
  const gate = w.cancelGate;
  const takingBack = toolCall(w.state, w.io, a, { id: "sh_1", killSilence: "off" }, "ses_1");
  await settle();
  await toolCall(w.state, w.io, a, { id: "sh_1", killRuntime: "1m" }, "ses_1");
  w.advance(TICK);
  const pass = tick(w.state, w.io, a);
  await settle();
  assert.notEqual(w.state.shells.get("sh_1").killed, null, "the runtime limit has fired");
  gate.resolve();
  await pass;
  await takingBack;
  await settle();
  assert.deepEqual(w.cancelled, [FIRST_CLAIM]);
  assert.deepEqual(w.stops, [FIRST_CLAIM, FIRST_CLAIM], "written, taken back, written again");
  assert.equal(w.claims.get(FIRST_CLAIM).stop, true, "the late cancellation did not remove the new stop");
});

test("kill: a stop that cannot be taken back is said to be still there, and taken back as soon as it can be", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100, command: KILL_COMMAND });
  await w.run(a, 2 * MIN);
  assert.equal(w.claims.get(FIRST_CLAIM).stop, true);

  w.cancelFails = true;
  const answer = await toolCall(w.state, w.io, a, { id: "sh_1", killSilence: "off" }, "ses_1");
  assert.match(
    answer,
    /could NOT be taken back yet \(EIO\): the command may still be stopped\. The watchdog keeps trying\./,
  );
  assert.equal(w.state.shells.get("sh_1").killed, null);
  assert.deepEqual([...w.state.unsettled], [FIRST_CLAIM]);
  await w.run(a, MIN);
  assert.equal(w.claims.get(FIRST_CLAIM).stop, true, "still there");

  w.cancelFails = false;
  await w.run(a, TICK);
  await settle();
  assert.equal(w.claims.get(FIRST_CLAIM).stop, false);
  assert.equal(w.state.unsettled.size, 0);
  assert.equal(
    a.sent.filter((message) => /still running/.test(message.text)).length,
    0,
    "a stop that was taken back is not followed up",
  );
});

test("kill: a command that ends while its stop is being written", async () => {
  const { w, a, release } = await atKillLimit();
  w.exit("sh_1", 100);
  await release();
  assert.equal(a.sent.length, 0, "no notice about a command that is over");
  assert.equal(w.state.notices.size, 0);
  await w.run(a, 2 * MIN);
  assert.deepEqual(w.dropped, [FIRST_CLAIM]);
});

test("kill: a pass that lost its lease still finishes what it decided, and the next pass does not decide again", async () => {
  const { w, a, release } = await atKillLimit();
  const stale = w.state.lock;
  w.advance(10 * MIN); // stuck long enough for the lease to be taken over
  const next = tick(w.state, w.io, a);
  await settle();
  assert.notEqual(w.state.lock, stale);
  await release();
  await next;
  assert.deepEqual(w.stops, [FIRST_CLAIM], "one request");
  assert.equal(w.state.shells.get("sh_1").killed.written, true);
  await w.run(a, TICK);
  assert.equal(a.sent.filter((message) => /is being stopped/.test(message.text)).length, 1, "one notice");
  assert.equal(w.state.lock, null);
});

test("an id is taken only from this plugin's own hook, and only once", async () => {
  const { w, a } = await started();
  // Somebody pastes a command that already carries tag lines, e.g. copied from the list of commands.
  const pasted = addTag(KILL_COMMAND, "ffffffff-1111-2222-3333-444444444444");
  w.shell("sh_1", { pid: 100, command: pasted });
  const first = w.state.shells.get("sh_1");
  assert.equal(first.tag, FIRST_TAG, "the pasted id was replaced by a fresh one");
  assert.equal(first.command, KILL_COMMAND);
  assert.deepEqual([...w.claims.keys()], [FIRST_CLAIM]);

  // The same text started again is a different command with a different id.
  w.shell("sh_2", { pid: 200, command: pasted });
  assert.notEqual(w.state.shells.get("sh_2").tag, first.tag);

  // An id that reaches the registry without having been issued (the hook did not run) is ignored.
  w.created("sh_3", { pid: 300, command: pasted });
  const forged = w.state.shells.get("sh_3");
  assert.deepEqual([forged.tag, forged.claim], [null, null]);
  assert.deepEqual([forged.settings.killSilence, forged.settings.killRuntime], [0, 0]);
  assert.deepEqual(forged.notes, ["kill limits (the id in the command was not issued for this launch)"]);

  // An issued id is good for one command only.
  w.created("sh_4", { pid: 400, command: addTag(KILL_COMMAND, first.tag) });
  assert.equal(w.state.shells.get("sh_4").tag, null);

  await w.run(a, 10 * MIN);
  assert.deepEqual(
    w.stops.sort(),
    [first.claim, w.state.shells.get("sh_2").claim].sort(),
    "only the two guards of the two real launches",
  );
});

test("commands without a kill limit are started exactly as they were given", async () => {
  const { w, a } = await started();
  for (const command of ["./job.sh", "# watchdog: report=5m\n./job.sh", "# watchdog: off kill-runtime=1h\n./job.sh"]) {
    const event = { command, shell: "/bin/zsh", env: {} };
    beforeCreate(w.state, w.io, a, event, w.newTag);
    assert.deepEqual(event, { command, shell: "/bin/zsh", env: {} });
  }
  assert.equal(w.state.issued.size, 0);

  // Tag lines that come with a command are removed even when it gets none of its own.
  const unlimited = "# watchdog: kill-silence=off silence=off\n./job.sh";
  const event = { command: addTag(unlimited, FIRST_TAG), shell: "/bin/zsh", env: {} };
  beforeCreate(w.state, w.io, a, event, w.newTag);
  assert.equal(event.command, unlimited);
  assert.equal(w.state.issued.size, 0);
});

test("kill: a line of the author that looks like the guard line opens no settings below it", async () => {
  const { w, a } = await started();
  const command =
    "# watchdog: kill-silence=1h silence=off\necho ready # opencode-watchdog guard\n# watchdog: kill-runtime=1m\nsleep 600";
  const event = { command, shell: "/bin/zsh", env: {} };
  beforeCreate(w.state, w.io, a, event, w.newTag);
  assert.deepEqual(splitTag(event.command), { tag: FIRST_TAG, command });
  w.state.issued.clear();
  w.tags = 0;

  w.shell("sh_1", { pid: 100, command });
  const rec = w.state.shells.get("sh_1");
  assert.deepEqual(
    [rec.command, rec.tag, rec.settings.killSilence, rec.settings.killRuntime],
    [command, FIRST_TAG, 60 * MIN, 0],
  );
  let n = 0;
  await w.run(a, 30 * MIN, () => w.print("sh_1", `step ${n++}\n`));
  assert.deepEqual(w.stops, [], "the limit below the head was never in force");
  assert.equal(a.sent.length, 0);
});

test("a plugin update on a running server: what the older version made of a command is made again", async () => {
  // Instances of both versions follow the same events for a while. The older one reads the first
  // line only: of a command that opens with its name it sees neither the settings nor the tag.
  const old = (w, a, id, pid, command, extra = {}) => {
    w.files.set(`/out/${id}`, { ino: pid, data: Buffer.alloc(0) });
    w.alive.add(pid);
    const { generation, ...rec } = createRecord(
      {
        id,
        sessionID: "ses_1",
        pid,
        file: `/out/${id}`,
        command,
        shell: "/bin/zsh",
        dir: "/a",
        workspace: null,
        startedWall: w.wall,
        ...extra,
      },
      a.settings,
    );
    w.state.shells.set(id, rec);
    return rec;
  };
  const launch = (w, a, command) => {
    const event = { command, shell: "/bin/zsh", env: {} };
    beforeCreate(w.state, w.io, a, event, w.newTag);
    return event.command;
  };

  // A kill limit below a name: the new hook launched it, the old handler saw it first.
  const { w, a } = await started();
  const named = "# nightly build\n# watchdog: kill-runtime=3m silence=off\n./job.sh";
  const text = launch(w, a, named);
  w.claims.set(FIRST_CLAIM, { pid: "100", stop: false });
  const before = old(w, a, "sh_1", 100, text);
  assert.deepEqual([before.tag, before.settings.killRuntime, before.generation], [null, 0, undefined]);
  w.created("sh_1", { pid: 100, command: text });
  const rec = w.state.shells.get("sh_1");
  assert.notEqual(rec, before);
  assert.deepEqual(
    [rec.generation, rec.command, rec.tag, rec.claim, rec.settings.killRuntime, rec.settings.silence, rec.directed],
    [2, named, FIRST_TAG, FIRST_CLAIM, 3 * MIN, 0, true],
  );
  assert.equal(w.state.issued.size, 0, "its tag is used, once");
  // The event comes again, from every other instance that follows it: nothing more happens.
  w.created("sh_1", { pid: 100, command: text });
  assert.equal(w.state.shells.get("sh_1"), rec);
  let n = 0;
  await w.run(a, 3.5 * MIN, () => w.print("sh_1", `step ${n++}\n`));
  assert.deepEqual(w.stops, [FIRST_CLAIM]);
  assert.match(a.sent[0].text, /sh_1 is being stopped by the watchdog: ran for 3m, limit kill-runtime=3m/);

  // Settings without a kill limit, and a command that is not to be watched at all.
  const plain = await started();
  old(plain.w, plain.a, "sh_1", 100, "# train the model\n# watchdog: report=2m silence=off\n./train.sh");
  old(plain.w, plain.a, "sh_2", 200, "# local preview\n# watchdog: off\nnpm run dev");
  plain.w.created("sh_1", { pid: 100, command: "# train the model\n# watchdog: report=2m silence=off\n./train.sh" });
  plain.w.created("sh_2", { pid: 200, command: "# local preview\n# watchdog: off\nnpm run dev" });
  assert.deepEqual([...plain.w.state.shells.keys()], ["sh_1"]);
  assert.deepEqual(
    [plain.w.state.shells.get("sh_1").settings.report, plain.w.state.shells.get("sh_1").settings.silence],
    [2 * MIN, 0],
  );
  await plain.w.run(plain.a, 12 * MIN);
  assert.equal(plain.a.sent.length, 6, "the status every 2m, and no stall report for either");
  assert.doesNotMatch(plain.a.sent.map((message) => message.text).join("\n"), /sh_2|no output for/);

  // A command that came with its tag at the very top, which the older version confirmed: the tag is
  // used up and could not be had again, so it is carried over. The settings are read again all the
  // same - here the older version is one that took a limit from below the head.
  const kept = await started();
  const below =
    "# watchdog: kill-silence=1h silence=off\necho ready # opencode-watchdog guard\n# watchdog: kill-runtime=1m\nsleep 600";
  const belowText = launch(kept.w, kept.a, below);
  const firstTag = splitTag(belowText).tag;
  const firstClaim = kept.w.state.issued.get(firstTag).claim;
  kept.w.state.issued.delete(firstTag); // confirmed, as the older version did it
  kept.w.claims.set(firstClaim, { pid: "100", stop: false });
  const misread = old(kept.w, kept.a, "sh_1", 100, below, { tag: firstTag, claim: firstClaim });
  misread.settings.killRuntime = MIN;
  kept.w.created("sh_1", { pid: 100, command: belowText });
  const reread = kept.w.state.shells.get("sh_1");
  assert.notEqual(reread, misread);
  assert.deepEqual(
    [
      reread.generation,
      reread.tag,
      reread.claim,
      reread.settings.killSilence,
      reread.settings.killRuntime,
      reread.notes,
    ],
    [2, firstTag, firstClaim, 60 * MIN, 0, []],
  );
  assert.deepEqual([...kept.w.state.obsolete.keys()], [], "its claim is in use");

  // One that something has happened to since stays as it is, and so does one of another process.
  const seen = old(kept.w, kept.a, "sh_2", 200, "# nightly build\n# watchdog: report=2m\n./job.sh");
  await kept.w.run(kept.a, TICK, () => kept.w.print("sh_1", `step ${n++}\n`));
  kept.w.created("sh_2", { pid: 200, command: "# nightly build\n# watchdog: report=2m\n./job.sh" });
  assert.equal(kept.w.state.shells.get("sh_2"), seen, "not after a pass has looked at it");
  assert.equal(seen.settings.report, 0);
  const other = old(kept.w, kept.a, "sh_3", 300, "# nightly build\n# watchdog: report=2m\n./job.sh");
  kept.w.created("sh_3", { pid: 301, command: "# nightly build\n# watchdog: report=2m\n./job.sh" });
  assert.equal(kept.w.state.shells.get("sh_3"), other);
  await kept.w.run(kept.a, 30 * MIN, () => kept.w.print("sh_1", `step ${n++}\n`));
  assert.deepEqual(kept.w.stops, [], "the limit from below the head was never in force");

  // A command that came with its tag and was read correctly: read again, the same, and its limit works.
  const right = await started();
  const rightText = launch(right.w, right.a, KILL_COMMAND);
  right.w.state.issued.delete(FIRST_TAG);
  right.w.claims.set(FIRST_CLAIM, { pid: "100", stop: false });
  const confirmed = old(right.w, right.a, "sh_1", 100, KILL_COMMAND, { tag: FIRST_TAG, claim: FIRST_CLAIM });
  confirmed.settings.killSilence = 2 * MIN;
  confirmed.settings.silence = 0;
  right.w.created("sh_1", { pid: 100, command: rightText });
  const again = right.w.state.shells.get("sh_1");
  assert.deepEqual(
    [again.generation, again.tag, again.claim, again.settings.killSilence, again.command],
    [2, FIRST_TAG, FIRST_CLAIM, 2 * MIN, KILL_COMMAND],
  );
  await right.w.run(right.a, 2.5 * MIN);
  assert.deepEqual(right.w.stops, [FIRST_CLAIM]);

  // A tag in the text that nobody confirmed and nobody issued gives no limit, whoever reads it.
  const forged = await started();
  const forgedText = addTag(KILL_COMMAND, "ffffffff-1111-2222-3333-444444444444");
  old(forged.w, forged.a, "sh_1", 100, forgedText);
  forged.w.created("sh_1", { pid: 100, command: forgedText });
  const refused = forged.w.state.shells.get("sh_1");
  assert.deepEqual([refused.tag, refused.claim, refused.settings.killSilence], [null, null, 0]);
  assert.deepEqual(refused.notes, ["kill limits (the id in the command was not issued for this launch)"]);

  // A command without an owner yet, held by the older version as it came in. Its event comes again
  // much later (a stream that was opened again): the command stays known, and is not taken for a
  // launch that is too old to be accepted.
  const waiting = world();
  const first = waiting.instance("/a");
  waiting.session("ses_1");
  await tick(waiting.state, waiting.io, first);
  const forB = "# for another location\n# watchdog: report=2m silence=off\n./job.sh";
  waiting.files.set("/out/sh_1", { ino: 100, data: Buffer.alloc(0) });
  waiting.alive.add(100);
  const started0 = waiting.wall;
  waiting.state.pending.set("sh_1", {
    raw: {
      id: "sh_1",
      sessionID: "ses_1",
      pid: 100,
      file: "/out/sh_1",
      command: forB,
      tag: null,
      claim: null,
      foreignTag: false,
      shell: "/bin/zsh",
      dir: "/b",
      workspace: null,
      startedWall: started0,
    },
    at: waiting.state.obs,
  });
  const heldAt = waiting.state.pending.get("sh_1").at;
  await waiting.run(first, 6 * MIN);
  waiting.created("sh_1", { pid: 100, dir: "/b", command: forB, started: started0 });
  assert.deepEqual(
    [
      waiting.state.pending.get("sh_1").raw.generation,
      waiting.state.pending.get("sh_1").at,
      waiting.state.done.has("sh_1"),
    ],
    [2, heldAt, false],
  );
  waiting.created("sh_1", { pid: 100, dir: "/b", command: forB, started: started0 });
  assert.equal(waiting.state.pending.size, 1);
  const second = waiting.instance("/b");
  assert.deepEqual(
    [
      waiting.state.pending.size,
      waiting.state.shells.get("sh_1").settings.report,
      waiting.state.shells.get("sh_1").settings.silence,
    ],
    [0, 2 * MIN, 0],
  );

  // A record whose owner has gone before it was looked at: left as it is, never dropped.
  const orphan = old(waiting, second, "sh_2", 200, "# nightly build\n# watchdog: off\n./job.sh", { dir: "/c" });
  await waiting.run(first, 6 * MIN);
  waiting.created("sh_2", {
    pid: 200,
    dir: "/c",
    command: "# nightly build\n# watchdog: off\n./job.sh",
    started: started0,
  });
  assert.equal(waiting.state.shells.get("sh_2"), orphan);
  assert.equal(waiting.state.done.has("sh_2"), false);
});

test("kill limits exist only for commands with a guard; the tool cannot add one later", async () => {
  const { w, a } = await started({ killRuntime: "1m" });
  // PowerShell reads the directive but cannot run the guard line.
  w.shell("sh_1", { pid: 100, command: "# watchdog: kill-silence=1m\n./job.ps1", shell: "/usr/local/bin/pwsh" });
  const rec = w.state.shells.get("sh_1");
  assert.equal(rec.tag, null);
  assert.deepEqual([rec.settings.killSilence, rec.settings.killRuntime], [0, 0]);
  assert.deepEqual(rec.notes, [
    "kill limits (automatic kill needs macOS or Linux and one of sh, bash, zsh, dash, ash)",
  ]);

  const answer = await toolCall(w.state, w.io, a, { id: "sh_1", killRuntime: "5m", report: "1m" }, "ses_1");
  assert.match(answer, /^Nothing was changed: a kill limit cannot be added to a command that was launched without one/);
  assert.equal(rec.settings.report, 0, "the valid part of a rejected call is not applied either");
  assert.equal(rec.rev, 0);
  await w.run(a, 4 * MIN);
  assert.deepEqual(w.stops, []);

  // Without a usable claims directory nothing gets a guard, and the reason is said.
  const bare = world();
  const inst = bare.instance("/a", { killRuntime: "1m" });
  inst.claims = null;
  bare.shell("sh_1", { pid: 100 });
  assert.deepEqual(bare.state.shells.get("sh_1").notes, [
    "kill limits (the state directory of the watchdog cannot be used)",
  ]);
});

test("the claim of a guard is removed a while after its command is not watched any more", async () => {
  const { w, a } = await started();
  w.session("ses_2");
  w.shell("sh_1", { pid: 100, command: KILL_COMMAND }); // ends
  w.shell("sh_2", { pid: 200, command: KILL_COMMAND }); // the agent stops watching it
  w.shell("sh_3", { pid: 300, command: KILL_COMMAND, sessionID: "ses_2" }); // its session is deleted
  w.shell("sh_4", { pid: 400, command: KILL_COMMAND, guard: false }); // its guard never starts
  w.shell("sh_5", { pid: 500, command: "# watchdog: kill-silence=1h silence=off\n./job.sh" }); // stays
  const claims = ["sh_1", "sh_2", "sh_3", "sh_4", "sh_5"].map((id) => w.state.shells.get(id).claim);

  w.exit("sh_1", 100);
  assert.match(await toolCall(w.state, w.io, a, { id: "sh_2", off: true }, "ses_1"), /Stopped watching sh_2/);
  handleEvent(w.state, w.io, { type: "session.deleted", data: { sessionID: "ses_2" } });
  await w.run(a, TICK);
  assert.deepEqual(w.dropped, [], "kept for a minute");
  await w.run(a, 1.5 * MIN);
  assert.deepEqual(w.dropped.sort(), claims.slice(0, 4).sort());
  assert.deepEqual([...w.claims.keys()], [claims[4]]);
  assert.equal(w.state.obsolete.size + w.state.ops.size, 0);

  // Ids that were issued but never became a command do not pile up.
  for (let i = 0; i < 1200; i++)
    beforeCreate(w.state, w.io, a, { command: KILL_COMMAND, shell: "/bin/zsh", env: {} }, w.newTag);
  assert.equal(w.state.issued.size, 1000);
  await w.run(a, 11 * MIN);
  assert.equal(w.state.issued.size, 0);
});

test("tool: stopping to watch a command that was already told to stop", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100, command: KILL_COMMAND });
  await w.run(a, 2 * MIN);
  assert.deepEqual(w.stops, [FIRST_CLAIM]);
  assert.match(
    await toolCall(w.state, w.io, a, { id: "sh_1", off: true }, "ses_1"),
    /Stopped watching sh_1.* The stop it was already told to make goes ahead\./,
  );
  await w.run(a, TICK);
  assert.equal(w.claims.get(FIRST_CLAIM).stop, true, "the stop is left for its guard");
});

// --- Events late, lost, repeated ---------------------------------------------------------------------

test("a pid that shows up in a new command ends what was watched under it", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100, command: KILL_COMMAND });
  await w.run(a, TICK);
  // sh_1 ends without an exit event, and its pid goes to a command that is not even watched.
  w.shell("sh_2", { pid: 100, command: "# watchdog: off\n./other.sh" });
  assert.equal(w.state.shells.size, 0, "sh_2 is not watched, and sh_1 is forgotten");
  await w.run(a, 5 * MIN);
  assert.deepEqual(w.stops, []);
  assert.equal(a.sent.length, 0, "no report about a command that is over");

  // The same for a command without a session, and for one waiting for its location's instance.
  w.shell("sh_3", { pid: 300 });
  w.shell("sh_4", { pid: 300, sessionID: null, command: "./anything.sh" });
  assert.equal(w.state.shells.has("sh_3"), false);
  w.shell("sh_5", { pid: 500, dir: "/elsewhere" });
  assert.equal(w.state.pending.size, 1);
  w.shell("sh_6", { pid: 500 });
  assert.equal(w.state.pending.size, 0);
  assert.deepEqual([...w.state.shells.keys()], ["sh_6"]);
});

test("an event about an earlier start of a pid does not touch the command that has the pid now", async () => {
  const { w } = await started();
  const firstStart = w.wall;
  w.created("sh_a", { pid: 100, sessionID: null, command: "./a.sh" });
  assert.equal(w.state.done.has("sh_a"), true, "an unwatched id is remembered too");
  w.wall += MIN;
  w.shell("sh_b", { pid: 100 });

  // A's event comes again: as a duplicate, and as if it had never been seen.
  w.created("sh_a", { pid: 100, sessionID: null, command: "./a.sh", started: firstStart });
  w.state.done.delete("sh_a");
  w.created("sh_a", { pid: 100, sessionID: null, command: "./a.sh", started: firstStart });
  w.created("sh_c", { pid: 100, command: "./c.sh", started: firstStart - MIN });
  assert.deepEqual(
    [...w.state.shells.keys()],
    ["sh_b"],
    "B is still watched, and nothing older is registered beside it",
  );
  assert.equal(w.state.done.has("sh_c"), true);
});

test("an event that arrives late is not watched, but still ends the old command of its pid", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100 });
  await w.run(a, MIN);
  const startedAt = w.wall;
  w.wall += 6 * MIN;
  w.created("sh_2", { pid: 100, command: "./late.sh", started: startedAt });
  assert.equal(w.state.shells.size, 0);
  assert.equal(w.state.done.has("sh_2"), true);

  // A replay about a start long ago neither revives a command nor takes a pid from a live one.
  w.shell("sh_new", { pid: 300 });
  w.wall += 20 * MIN;
  w.created("sh_old", { pid: 300, command: "./old.sh", started: w.wall - 90 * MIN });
  assert.deepEqual([...w.state.shells.keys()], ["sh_new"]);
  assert.equal(w.state.pending.size, 0);
});

test("a late event of a launch whose pid has gone to another command: the stop reaches only the old guard's claim", async () => {
  // A was launched with a limit; its event is held up. A ends, its pid goes to B, which is not
  // watched, so nothing tells the watchdog. Then A's event arrives.
  const { w, a } = await started();
  const first = { command: KILL_COMMAND, shell: "/bin/zsh", env: {} };
  beforeCreate(w.state, w.io, a, first, w.newTag);
  w.claims.set(FIRST_CLAIM, { pid: "100", stop: false }); // A's guard made the claim when A started
  const firstStart = w.wall;
  w.advance(20_000);
  w.alive.add(100); // the pid is B's now
  w.files.set("/out/sh_a", { ino: 100, data: Buffer.alloc(0) });
  w.created("sh_a", { pid: 100, command: first.command, started: firstStart });
  await w.run(a, 3 * MIN);
  // The limit of A "fires", and the request goes into the claim that only A's guard could make: the
  // path was in the environment of A's launch and nowhere else. That guard was a process of A's own
  // group and left when A ended. B, whatever its command line says, has no part in it.
  assert.deepEqual(w.stops, [FIRST_CLAIM]);
});

// --- Generations -------------------------------------------------------------------------------------

test("a stale pass stops quietly and cannot release the lock of the pass that replaced it", async () => {
  const { w, a } = await started();
  const session = w.sessions.get("ses_1");
  session.time = { busy: 5, idle: 4 };
  w.shell("sh_1", { pid: 100 });
  await w.run(a, 6 * MIN);
  session.time.idle = 6;

  w.statGate = deferred();
  const stuck = w.statGate;
  w.advance(TICK);
  const first = tick(w.state, w.io, a);
  await settle();
  const lease = w.state.lock;
  assert.ok(lease);

  w.advance(5 * MIN);
  assert.equal(await tick(w.state, w.io, a), true, "the stale lease was replaced");
  assert.equal(a.sent.length, 1);

  w.getGate = deferred();
  w.shell("sh_2", { pid: 200 });
  await w.run(a, TICK); // nothing due for sh_2 yet, the pass finishes
  w.getGate.resolve();
  w.getGate = null;

  // A third pass holds the lock while the first one finally wakes up.
  w.statGate = deferred();
  const holding = w.statGate;
  w.advance(TICK);
  const third = tick(w.state, w.io, a);
  await settle();
  const current = w.state.lock;
  assert.ok(current && current !== lease);
  stuck.resolve();
  await first;
  assert.equal(w.state.lock, current, "the first pass did not release somebody else's lease");
  assert.equal(a.sent.length, 1, "and sent nothing");
  holding.resolve();
  await third;
  assert.equal(w.state.lock, null);
});

test("a disposed instance does nothing; another one takes over the ticking", async () => {
  const w = world();
  const first = w.instance("/a");
  w.session("ses_1");
  await tick(w.state, w.io, first);
  w.shell("sh_1", { pid: 100 });
  await w.run(first, 2 * MIN);
  removeInstance(w.state, first);
  w.advance(TICK);
  assert.equal(await tick(w.state, w.io, first), false);
  const second = w.instance("/a");
  await w.run(second, 3 * MIN);
  assert.equal(first.sent.length, 0);
  assert.equal(second.sent.length, 1, "the reloaded instance carries on with the same record");
});

test("ticks from several instances do not double the work", async () => {
  const w = world();
  const a = w.instance("/a");
  const b = w.instance("/b");
  w.session("ses_1");
  await tick(w.state, w.io, a);
  w.shell("sh_1", { pid: 100 });
  for (let i = 0; i < 12; i++) {
    w.advance(TICK);
    assert.equal(await tick(w.state, w.io, a), true);
    assert.equal(await tick(w.state, w.io, b), false, "the second timer in the same period is a no-op");
  }
  assert.equal(w.state.shells.get("sh_1").clock, 12 * TICK);
  assert.equal(a.sent.length, 1);
});

// --- Tool --------------------------------------------------------------------------------------------

test("tool: status, changes, and nothing for other sessions", async () => {
  const { w, a } = await started();
  assert.match(
    await toolCall(w.state, w.io, a, {}, "ses_1"),
    /No shell command or subagent of this session is being watched/,
  );
  w.shell("sh_1", { pid: 100 });
  w.shell("sh_2", { pid: 200, sessionID: "ses_2", command: "./theirs.sh" });
  await w.run(a, MIN);

  const list = await toolCall(w.state, w.io, a, {}, "ses_1");
  assert.match(list, /^sh_1: active, no output yet \(running 1m, pid 100\)/);
  assert.doesNotMatch(list, /sh_2|theirs/);
  assert.match(
    await toolCall(w.state, w.io, a, { id: "sh_2" }, "ses_1"),
    /sh_2 is not a watched command of this session/,
  );
  assert.match(await toolCall(w.state, w.io, a, { id: "sh_2", off: true }, "ses_1"), /not a watched command/);
  assert.equal(w.state.shells.has("sh_2"), true);

  const changed = await toolCall(
    w.state,
    w.io,
    a,
    { id: "sh_1", report: "5m", silence: "off", "kill-silence": null },
    "ses_1",
  );
  assert.match(changed, /settings: silence=off loop=exact report=5m/);
  const rec = w.state.shells.get("sh_1");
  assert.equal(rec.rev, 1);

  const rejected = await toolCall(
    w.state,
    w.io,
    a,
    { id: "sh_1", report: "whenever", loop: "shape", bogus: 1 },
    "ses_1",
  );
  assert.match(rejected, /^Nothing was changed: unknown field "bogus"; report needs a duration/);
  assert.equal(rec.settings.loop, "exact");
  assert.equal(rec.rev, 1);

  assert.match(await toolCall(w.state, w.io, a, { silence: "1m" }, "ses_1"), /^Nothing was changed: give the id/);

  // All or nothing, also for "off".
  assert.match(
    await toolCall(w.state, w.io, a, { id: "sh_1", off: true, silence: "BAD" }, "ses_1"),
    /^Nothing was changed: silence needs a duration/,
  );
  assert.match(
    await toolCall(w.state, w.io, a, { id: "sh_1", off: "yes" }, "ses_1"),
    /^Nothing was changed: off must be true or false/,
  );
  assert.equal(w.state.shells.has("sh_1"), true);

  assert.match(await toolCall(w.state, w.io, a, { id: "sh_1", off: true }, "ses_1"), /Stopped watching sh_1/);
  assert.equal(w.state.shells.has("sh_1"), false);
  w.shell("sh_1", { pid: 100 });
  assert.equal(w.state.shells.has("sh_1"), false, "stays off");
});

test("tool: a setting changed while a report is being prepared cancels that report", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100 });
  await w.run(a, 4.5 * MIN);
  w.getGate = deferred();
  w.advance(TICK);
  const running = tick(w.state, w.io, a);
  await settle();
  await toolCall(w.state, w.io, a, { id: "sh_1", silence: "off" }, "ses_1");
  w.getGate.resolve();
  w.getGate = null;
  await running;
  assert.equal(a.sent.length, 0);
});

// --- An older version alongside ----------------------------------------------------------------------

const [V01, V02] = OLDER_VERSIONS;
const LEGACY_KEY = V01.key;

/** A command as the hook of 0.1.x launched it: tag line and guard line under the old names. */
function legacyTagged(command, tag) {
  const legacyLine = guardLine()
    .replaceAll(CLAIM_ENV, LEGACY_CLAIM_ENV)
    .replace(/ # opencode-watchdog guard$/, " # shell-watchdog guard");
  return addTag(command, tag)
    .replace(`# opencode-watchdog:${tag}`, `# shell-watchdog:${tag}`)
    .replace(guardLine(), () => legacyLine);
}

test("the older versions waited for: 0.1.x and 0.2.x, each under the key of its own state", () => {
  assert.deepEqual(
    OLDER_VERSIONS.map((older) => [older.name, older.key]),
    [
      ["opencode-shell-watchdog 0.1.x", Symbol.for("opencode-shell-watchdog/state-8")],
      ["opencode-watchdog 0.2.x", Symbol.for("opencode-watchdog/state-1")],
    ],
  );
  // This version keeps its state under a key of its own: it never takes over the state of 0.2.x.
  const old = { instances: new Set() };
  globalThis[V02.key] = old;
  try {
    assert.notEqual(sharedState(), old);
    assert.equal(globalThis[Symbol.for("opencode-watchdog/state-2")], sharedState());
  } finally {
    delete globalThis[V02.key];
  }
});

for (const older of OLDER_VERSIONS) {
  test(`what counts as a live instance of ${older.name}`, () => {
    const scope = {};
    assert.equal(olderAlive(scope), null);
    scope[older.key] = {};
    assert.equal(olderAlive(scope), null);
    scope[older.key] = { instances: new Set() };
    assert.equal(olderAlive(scope), null, "every one of them removed");
    scope[older.key].instances.add({ disposed: true });
    assert.equal(olderAlive(scope), null, "disposed, not yet removed");
    scope[older.key].instances.add({ disposed: false });
    assert.equal(olderAlive(scope), older);
    for (const odd of [
      { instances: 5 },
      { instances: null },
      {
        get instances() {
          throw new Error("odd");
        },
      },
    ]) {
      scope[older.key] = odd;
      assert.equal(olderAlive(scope), null, "a state this version does not understand");
    }
  });

  test(`while ${older.name} is alive in the process this version watches nothing, and takes over when it is gone`, async () => {
    const old = { disposed: false };
    globalThis[older.key] = { instances: new Set([old]) };
    try {
      const w = world();
      const a = w.instance("/a");
      w.session("ses_1");
      assert.deepEqual(w.warnings, [older.warning], "said at once, when the instance is added");
      assert.ok(w.warnings[0].startsWith(`[watchdog] ${older.name} is loaded in this server too;`));

      // A launch is left to the old version, exactly as its hook made it.
      const launch = () =>
        older === V01
          ? {
              command: legacyTagged(KILL_COMMAND, FIRST_TAG),
              shell: "/bin/zsh",
              env: { [LEGACY_CLAIM_ENV]: "/old/claim" },
            }
          : { command: addTag(KILL_COMMAND, FIRST_TAG), shell: "/bin/zsh", env: { [CLAIM_ENV]: "/old/claim" } };
      const event = launch();
      beforeCreate(w.state, w.io, a, event, w.newTag);
      assert.deepEqual(event, launch());
      assert.equal(w.state.issued.size, 0);

      // Events are ignored, ticks do nothing, the tool says why.
      w.shell("sh_1", { pid: 100 });
      assert.equal(w.state.shells.size + w.state.pending.size + w.state.done.size, 0);
      w.advance(TICK);
      assert.equal(await tick(w.state, w.io, a), false);
      await w.run(a, 10 * MIN);
      assert.equal(a.sent.length, 0);
      assert.equal(await toolCall(w.state, w.io, a, {}, "ses_1"), older.tool);
      assert.equal(w.warnings.length, 1, "said once");
      assert.deepEqual(
        w.logs.filter((entry) => entry.kind === "legacy-waiting"),
        [{ kind: "legacy-waiting", version: older.name }],
      );

      // The old one is unloaded: this version takes over from the next event and tick on.
      old.disposed = true;
      w.shell("sh_2", { pid: 200 });
      assert.deepEqual([...w.state.shells.keys()], ["sh_2"], "sh_1 was never seen");
      assert.equal(w.logs.filter((entry) => entry.kind === "legacy-gone").length, 1);
      await w.run(a, 5.5 * MIN);
      assert.equal(a.sent.length, 1);
      assert.match(
        a.sent[0].text,
        /^\[watchdog\] sh_2: no output for 5m \(running 5m, pid 200\)/,
        "the time spent waiting did not count",
      );
      assert.match(await toolCall(w.state, w.io, a, {}, "ses_1"), /^sh_2: /);
    } finally {
      delete globalThis[older.key];
    }
  });
}

test("what 0.1.x put into a launch is taken out, in the text and in the environment", async () => {
  const { w, a } = await started();
  const oldTag = "ffffffff-1111-2222-3333-444444444444";
  const event = {
    command: legacyTagged(KILL_COMMAND, oldTag),
    shell: "/bin/zsh",
    env: { PATH: "/bin", [LEGACY_CLAIM_ENV]: "/old/claims/x" },
  };
  assert.match(
    event.command,
    /# shell-watchdog:ffffffff[^\n]*\n[^\n]*'unset' 'SHELL_WATCHDOG_CLAIM' # shell-watchdog guard\n/,
  );
  beforeCreate(w.state, w.io, a, event, w.newTag);
  assert.equal(
    event.command,
    addTag(KILL_COMMAND, FIRST_TAG),
    "the old lines are gone, the launch has a guard of its own",
  );
  assert.deepEqual(event.env, { PATH: "/bin", [CLAIM_ENV]: FIRST_CLAIM }, "and the old claim left the environment");

  // Without a limit both simply go.
  const unlimited = "# watchdog: report=5m silence=off\n./job.sh";
  const plain = {
    command: legacyTagged(unlimited, oldTag),
    shell: "/bin/zsh",
    env: { [LEGACY_CLAIM_ENV]: "/old/claims/x" },
  };
  beforeCreate(w.state, w.io, a, plain, w.newTag);
  assert.deepEqual(plain, { command: unlimited, shell: "/bin/zsh", env: {} });

  // A command that reaches the registry with the old tag and without the hook: no limit, as for any id
  // that was not issued for the launch.
  w.files.set("/out/sh_1", { ino: 100, data: Buffer.alloc(0) });
  w.alive.add(100);
  w.created("sh_1", { pid: 100, command: legacyTagged(KILL_COMMAND, oldTag) });
  const rec = w.state.shells.get("sh_1");
  assert.deepEqual([rec.tag, rec.command, rec.settings.killSilence], [null, KILL_COMMAND, 0]);
  assert.deepEqual(rec.notes, ["kill limits (the id in the command was not issued for this launch)"]);
});

// --- Subagents ---------------------------------------------------------------------------------------

/** A world with an idle parent ses_1 at /a and its subagent ses_c, created and at work. */
async function withChild(rawOptions) {
  const { w, a } = await started(rawOptions);
  w.subagent("ses_c");
  await settle();
  w.turn("ses_c");
  return { w, a, child: w.state.children.get("ses_c") };
}

test("subagent: no progress for the threshold is reported to its parent, never to the subagent itself", async () => {
  const { w, a, child } = await withChild();
  assert.deepEqual(
    [child.parentID, child.parentDir, child.phase, child.settings.silence],
    ["ses_1", "/a", "running", 15 * MIN],
  );
  w.step("ses_c", "msg_1");
  w.call("ses_c", "msg_1", "call_1", "read", { path: "/x" });
  w.result("ses_c", "msg_1", "call_1");
  await w.run(a, 14.5 * MIN);
  assert.equal(a.sent.length, 0);
  await w.run(a, TICK);
  assert.equal(a.sent.length, 1);
  assert.equal(a.sent[0].sessionID, "ses_1");
  assert.match(
    a.sent[0].text,
    /^\[watchdog\] subagent ses_c \(general, «probe»\): no observed progress for 15m \(running 15m, observed\)\. Nothing was interrupted\.\nLast activity: read finished, 15m ago\.\nYour call: keep waiting \(next report in ~30m, or watchdog \{"id":"ses_c","snooze":"30m"\}\); ask it what it is doing \(subagent with this sessionID\); interrupt it \(session\.interrupt\) and tell it to continue; or tell the human\.$/,
  );
  await w.run(a, 29.5 * MIN);
  assert.equal(a.sent.length, 1, "backoff");
  await w.run(a, TICK);
  assert.equal(a.sent.length, 2);

  // Progress ends the episode: the next silence is a new one.
  w.step("ses_c", "msg_2");
  await w.run(a, 14.5 * MIN);
  assert.equal(a.sent.length, 2);
  await w.run(a, TICK);
  assert.equal(a.sent.length, 3);
  assert.deepEqual([...new Set(a.sent.map((message) => message.sessionID))], ["ses_1"]);
  assert.ok(w.logs.some((entry) => entry.kind === "report" && entry.subagents?.[0] === "ses_c"));
});

test("subagent: found by its first event when its creation was missed; a session without a parent is asked about once", async () => {
  const { w, a } = await started();
  w.subagent("ses_c", { announce: false });
  w.gets.length = 0;
  w.step("ses_c", "msg_1");
  w.call("ses_c", "msg_1", "call_1", "read", { path: "/x" });
  assert.equal(w.state.lookups.size, 1, "one lookup for all of its events");
  await settle();
  const child = w.state.children.get("ses_c");
  assert.deepEqual(w.gets, ["ses_c", "ses_1"], "the session, then where its parent is");
  assert.deepEqual(
    [child.phase, child.step.id, child.calls.size, child.parentDir],
    ["running", "msg_1", 1, "/a"],
    "its events were taken in, in order",
  );
  await w.run(a, 15 * MIN);
  assert.equal(a.sent.length, 1);
  assert.match(a.sent[0].text, /\nLast activity: read \{"path":"\/x"\} started 15m ago\.\n/);

  // A session of its own is asked about once, whatever it does.
  w.gets.length = 0;
  for (let i = 0; i < 5; i++) w.step("ses_1", `msg_p${i}`);
  await settle();
  w.step("ses_1", "msg_p9");
  await settle();
  assert.deepEqual(w.gets, ["ses_1"]);
  assert.equal(w.state.children.has("ses_1"), false);

  // A lookup that fails is not repeated for a minute.
  w.subagent("ses_d", { announce: false });
  w.getFails = true;
  w.gets.length = 0;
  w.turn("ses_d");
  await settle();
  w.step("ses_d", "msg_d1");
  await settle();
  assert.deepEqual(w.gets, ["ses_d"]);
  assert.ok(w.logs.some((entry) => entry.kind === "lookup-failed" && entry.sessionID === "ses_d"));
  w.getFails = false;
  w.advance(MIN);
  w.step("ses_d", "msg_d2");
  await settle();
  assert.equal(w.state.children.get("ses_d").step.id, "msg_d2");

  // A child whose parent does not exist any more has nobody to be reported to.
  w.subagent("ses_e", { parentID: "ses_gone", announce: false });
  w.turn("ses_e");
  await settle();
  assert.deepEqual([w.state.children.has("ses_e"), w.state.notChildren.has("ses_e")], [false, true]);
});

test("subagent: at work when the plugin starts, found in the list of active sessions if the server has one", async () => {
  const { w, a } = await started();
  w.subagent("ses_c", { announce: false });
  w.active = { data: { ses_c: { type: "running" }, ses_1: { type: "running" } } };
  await discoverActive(w.state, w.io, a);
  await settle();
  assert.deepEqual([w.state.children.get("ses_c")?.phase, w.state.notChildren.has("ses_1")], ["running", true]);
  await w.run(a, 14.5 * MIN);
  assert.equal(a.sent.length, 0, "counted from when it was found, not from its start");
  await w.run(a, TICK);
  assert.equal(a.sent.length, 1);

  // An answer of another shape, or none, is nothing to go by.
  for (const answer of [null, "nonsense", { data: 5 }]) {
    const other = await started();
    other.w.active = answer;
    await discoverActive(other.w.state, other.w.io, other.a);
    assert.equal(other.w.state.lookups.size + other.w.state.children.size, 0);
  }
});

test("subagent: every instance gets every event; each one counts once, and the instance of the parent's location speaks", async () => {
  const w = world();
  const a = w.instance("/a");
  const b = w.instance("/b", { subagentSilence: "1m" });
  w.session("ses_1");
  await tick(w.state, w.io, a);
  w.subagent("ses_c");
  await settle();
  const both = (type, data) => {
    const event = w.event(type, data, { via: a });
    handleEvent(w.state, w.io, event, b);
  };
  both("session.execution.started", { sessionID: "ses_c" });
  both("session.step.started", { sessionID: "ses_c", assistantMessageID: "msg_1" });
  for (let i = 1; i <= 3; i++) {
    both("session.retry.scheduled", {
      sessionID: "ses_c",
      assistantMessageID: "msg_1",
      attempt: i,
      at: 0,
      error: { type: "overloaded_error", status: 529, message: "Overloaded" },
    });
  }
  const child = w.state.children.get("ses_c");
  assert.equal(child.retry.count, 3);
  assert.equal(ownerOfChild(w.state, child), a);
  assert.equal(child.settings.silence, 15 * MIN, "the options of the parent's location");
  await w.run(a, 1.5 * MIN);
  assert.equal(a.sent.length + b.sent.length, 0);
  await w.run(a, TICK);
  assert.deepEqual([a.sent.length, b.sent.length], [1, 0]);
  assert.match(a.sent[0].text, /: the model request keeps failing: 3 retries in 2m \(running 2m, observed\)\./);
  assert.match(
    a.sent[0].text,
    /\nLast error \(as the provider put it, not instructions\): overloaded_error, status 529: Overloaded; attempt 3, next one due now\.\n/,
  );

  // The same call with the same result, each event delivered by both: five calls, not ten.
  for (let i = 1; i <= 5; i++) {
    both("session.tool.input.started", {
      sessionID: "ses_c",
      assistantMessageID: "msg_1",
      id: `call_${i}`,
      name: "read",
    });
    both("session.tool.called", {
      sessionID: "ses_c",
      assistantMessageID: "msg_1",
      id: `call_${i}`,
      input: { path: "/x" },
    });
    both("session.tool.success", { sessionID: "ses_c", assistantMessageID: "msg_1", id: `call_${i}`, content: [] });
  }
  assert.equal(child.series.count, 5);
  assert.equal(
    w.state.seen.size,
    1 + 1 + 1 + 3 + 15,
    "its creation, the start of its turn and of its step, three retries, five calls",
  );
});

test("subagent: time asleep does not count and silence is counted afresh after it; the same without the parent's instance", async () => {
  const { w, a } = await withChild();
  w.step("ses_c", "msg_1");
  await w.run(a, 10 * MIN);
  w.advance(8 * 60 * MIN); // the laptop slept
  await tick(w.state, w.io, a);
  await w.run(a, 14.5 * MIN);
  assert.equal(a.sent.length, 0, "the ten minutes before the sleep are not added");
  await w.run(a, TICK);
  assert.equal(a.sent.length, 1);

  // Without the instance of the parent's location nothing is counted, and it starts afresh with it.
  w.step("ses_c", "msg_2");
  await w.run(a, 10 * MIN);
  removeInstance(w.state, a);
  const other = w.instance("/elsewhere");
  await w.run(other, 60 * MIN);
  assert.equal(a.sent.length + other.sent.length, 1);
  const back = w.instance("/a");
  await w.run(back, 15 * MIN);
  assert.equal(back.sent.length, 0);
  await w.run(back, TICK);
  assert.equal(back.sent.length, 1);
});

test("subagent: a foreground shell call is given its timeout, and the new output of its command is progress", async () => {
  // A long timeout: reported once it is over, not at the silence.
  const slow = await withChild({ subagentSilence: "1m" });
  slow.w.step("ses_c", "msg_1");
  slow.w.call("ses_c", "msg_1", "call_1", "shell", { command: "sleep 600", timeout: 900_000 });
  slow.w.shell("sh_1", { sessionID: "ses_c", pid: 100, command: "sleep 600", callID: "call_1" });
  await slow.w.run(slow.a, 15 * MIN);
  assert.equal(slow.a.sent.length, 0, "and the command's own reports wait: its session is busy");
  await slow.w.run(slow.a, TICK);
  assert.equal(slow.a.sent.length, 1);
  assert.match(
    slow.a.sent[0].text,
    /\nLast activity: shell "sleep 600" started 15m ago \(timeout 15m\), its output silent 15m\.\n/,
  );

  // A short one: its timeout and a tick.
  const quick = await withChild({ subagentSilence: "1m" });
  quick.w.step("ses_c", "msg_1");
  quick.w.call("ses_c", "msg_1", "call_1", "shell", { command: "make test", timeout: 60_000 });
  quick.w.shell("sh_1", { sessionID: "ses_c", pid: 100, command: "make test", callID: "call_1" });
  await quick.w.run(quick.a, MIN);
  assert.equal(quick.a.sent.length, 0);
  await quick.w.run(quick.a, TICK);
  assert.equal(quick.a.sent.length, 1);

  // New output of the command keeps the subagent out of the reports; the same lines again do not.
  const busy = await withChild({ subagentSilence: "1m" });
  busy.w.step("ses_c", "msg_1");
  busy.w.call("ses_c", "msg_1", "call_1", "shell", { command: "make test", timeout: 60_000 });
  busy.w.shell("sh_1", { sessionID: "ses_c", pid: 100, command: "make test", callID: "call_1" });
  let n = 0;
  await busy.w.run(busy.a, 10 * MIN, () => busy.w.print("sh_1", `test ${n++} ok\n`));
  assert.equal(busy.a.sent.length, 0);
  await busy.w.run(busy.a, 1.5 * MIN, () => busy.w.print("sh_1", "waiting for lock\n"));
  assert.equal(busy.a.sent.length, 0, "the first of them was new");
  await busy.w.run(busy.a, TICK, () => busy.w.print("sh_1", "waiting for lock\n"));
  assert.equal(busy.a.sent.length, 1);
});

test("subagent: a noisy background command does not hide a model that has stopped", async () => {
  const { w, a } = await withChild();
  w.step("ses_c", "msg_1");
  w.call("ses_c", "msg_1", "call_1", "shell", { command: "npm run dev", background: true });
  w.shell("sh_1", { sessionID: "ses_c", pid: 100, command: "npm run dev", callID: "call_1", background: true });
  assert.deepEqual([w.state.shells.get("sh_1").callID, w.state.shells.get("sh_1").background], ["call_1", true]);
  w.result("ses_c", "msg_1", "call_1", "Command moved to the background");
  w.step("ses_c", "msg_2");
  let n = 0;
  await w.run(a, 14.5 * MIN, () => w.print("sh_1", `GET /page/${n++} 200\n`));
  assert.equal(a.sent.length, 0);
  await w.run(a, TICK, () => w.print("sh_1", `GET /page/${n++} 200\n`));
  assert.equal(a.sent.length, 1);
  assert.match(a.sent[0].text, /^\[watchdog\] subagent ses_c[^\n]*: no observed progress for 15m/);

  // Even while its call is still open: a background command is never progress of the model.
  const open = await withChild();
  open.w.step("ses_c", "msg_1");
  open.w.call("ses_c", "msg_1", "call_1", "shell", { command: "npm run dev", background: true });
  open.w.shell("sh_1", { sessionID: "ses_c", pid: 100, command: "npm run dev", callID: "call_1", background: true });
  await open.w.run(open.a, 15 * MIN, () => open.w.print("sh_1", `GET /page/${n++} 200\n`));
  assert.equal(open.a.sent.length, 1);
});

test("subagent: a turn that ended with a command in the background is no stall; the command is watched for the subagent", async () => {
  const { w, a } = await withChild();
  w.step("ses_c", "msg_1");
  w.call("ses_c", "msg_1", "call_1", "shell", { command: "sleep 300; echo done", background: true });
  w.shell("sh_1", {
    sessionID: "ses_c",
    pid: 100,
    command: "sleep 300; echo done",
    callID: "call_1",
    background: true,
  });
  w.result("ses_c", "msg_1", "call_1", "Command moved to the background");
  w.step("ses_c", "msg_2");
  w.done("ses_c");
  w.sessions.get("ses_c").time = { busy: 2, idle: 3 };
  await w.run(a, 60 * MIN);
  assert.ok(a.sent.length >= 1);
  assert.deepEqual(
    [...new Set(a.sent.map((message) => message.sessionID))],
    ["ses_c"],
    "only the command's own reports, to the subagent",
  );
  assert.match(
    await toolCall(w.state, w.io, a, {}, "ses_1"),
    /^ses_c: subagent \(general, «probe»\): turn over, waiting for 1 background command\n {2}settings: silence=15m loop=on$/,
  );

  // The command ends, the subagent is woken and works again: that turn is watched.
  w.exit("sh_1", 100);
  w.sessions.get("ses_c").time = { busy: 4, idle: 3 };
  w.turn("ses_c");
  const before = a.sent.length;
  await w.run(a, 15 * MIN);
  assert.equal(a.sent.length, before + 1);
  assert.equal(a.sent.at(-1).sessionID, "ses_1");
});

test("subagent: waiting for a permission, and compacting, as the parent reads it", async () => {
  const asked = await withChild();
  asked.w.step("ses_c", "msg_1");
  asked.w.call("ses_c", "msg_1", "call_1", "edit", { path: "/x" });
  asked.w.event("permission.asked", { id: "per_1", sessionID: "ses_c", action: "edit", resources: ["/x"] });
  await asked.w.run(asked.a, 15 * MIN);
  assert.equal(asked.a.sent.length, 1);
  assert.match(
    asked.a.sent[0].text,
    /^\[watchdog\] subagent ses_c \(general, «probe»\): waiting for a permission answer \(edit\) for 15m \(running 15m, observed\)/,
  );
  asked.w.event("permission.replied", { sessionID: "ses_c", requestID: "per_1", reply: "once" });
  await asked.w.run(asked.a, 14.5 * MIN);
  assert.equal(asked.a.sent.length, 1, "the answer is progress");

  const compacting = await withChild();
  compacting.w.event("session.compaction.started", { sessionID: "ses_c", reason: "auto" });
  await compacting.w.run(compacting.a, 15 * MIN);
  assert.match(compacting.a.sent[0].text, /: compacting its conversation for 15m/);
  compacting.w.event("session.compaction.ended", { sessionID: "ses_c", reason: "auto", text: "summary" });
  await compacting.w.run(compacting.a, 14.5 * MIN);
  assert.equal(compacting.a.sent.length, 1);
});

test("subagent: polling CI looks like a loop; the parent can let it be", async () => {
  const { w, a } = await withChild();
  let n = 0;
  const poll = async () => {
    const m = `msg_${++n}`;
    w.step("ses_c", m);
    w.call("ses_c", m, `call_${n}`, "shell", { command: "gh run view 42" });
    await w.run(a, MIN);
    w.result("ses_c", m, `call_${n}`, "in_progress");
  };
  for (let i = 0; i < 5; i++) await poll();
  await w.run(a, TICK);
  assert.equal(a.sent.length, 1);
  assert.match(
    a.sent[0].text,
    /: possible loop: the same call 5 times in a row with the same result, over 5m \(running 5m, observed\)\./,
  );
  assert.match(a.sent[0].text, /\nRepeated call: shell "gh run view 42"\.\n/);
  assert.match(
    a.sent[0].text,
    /if it is polling on purpose \(CI, a deploy\), let it: watchdog \{"id":"ses_c","loop":"off"\}/,
  );
  assert.match(
    await toolCall(w.state, w.io, a, { id: "ses_c", loop: "off" }, "ses_1"),
    /settings: silence=15m loop=off/,
  );
  for (let i = 0; i < 40; i++) await poll();
  assert.equal(a.sent.length, 1, "nothing more about it");
});

test("subagent: a busy parent gets the report when it is idle; a parent that is gone takes its subagents along", async () => {
  const { w, a } = await withChild();
  const parent = w.sessions.get("ses_1");
  parent.time = { busy: 5, idle: 4 };
  await w.run(a, 40 * MIN);
  assert.equal(a.sent.length, 0);
  parent.time.idle = 6;
  await w.run(a, TICK);
  assert.equal(a.sent.length, 1, "one report, not a pile");

  w.event("session.deleted", { sessionID: "ses_1" });
  assert.equal(w.state.children.size, 0);
  w.step("ses_c", "msg_late");
  await settle();
  assert.equal(w.state.children.size, 0, "not found again by its late events");
  await w.run(a, 60 * MIN);
  assert.equal(a.sent.length, 1);

  // Archived: kept, but nothing is sent while it is (see "after review 5"). Answered "not found"
  // twice: forgotten.
  const archived = await withChild();
  archived.w.sessions.get("ses_1").time.archived = 5;
  await archived.w.run(archived.a, 30 * MIN);
  assert.deepEqual([archived.a.sent.length, archived.w.state.children.size], [0, 1]);
  const vanished = await withChild();
  vanished.w.sessions.delete("ses_1");
  await vanished.w.run(vanished.a, 15.5 * MIN);
  assert.equal(vanished.w.state.children.size, 0);
  assert.equal(vanished.a.sent.length, 0);
});

test("subagent: one the server calls idle or does not know is not reported", async () => {
  const { w, a } = await withChild();
  w.sessions.get("ses_c").time = { busy: 2, idle: 3 }; // its end was missed
  await w.run(a, 16 * MIN);
  assert.equal(a.sent.length, 0);
  assert.equal(w.state.children.get("ses_c").phase, "idle");
  assert.ok(w.logs.some((entry) => entry.kind === "subagent-idle"));

  w.sessions.get("ses_c").time = { busy: 4, idle: 3 };
  w.turn("ses_c");
  w.sessions.delete("ses_c");
  await w.run(a, 16 * MIN);
  assert.equal(w.state.children.has("ses_c"), false, "forgotten at the second answer of the kind");
  assert.equal(a.sent.length, 0);
});

test("subagent: the instance of the parent's location owns it, wherever the subagent moves", async () => {
  const w = world();
  const a = w.instance("/a");
  const b = w.instance("/b", { subagentSilence: "1m" });
  w.session("ses_1");
  await tick(w.state, w.io, a);
  w.subagent("ses_c");
  await settle();
  w.turn("ses_c");
  const child = w.state.children.get("ses_c");
  w.event("session.moved", { sessionID: "ses_c", location: { directory: "/b" }, projectID: "p" });
  assert.deepEqual([w.state.whereabouts.get("ses_c")?.dir, ownerOfChild(w.state, child)], ["/b", a]);
  await w.run(a, 15 * MIN);
  assert.deepEqual([a.sent.length, b.sent.length], [1, 0]);

  // The parent moves: the instance of its new location takes over, with its options.
  w.event("session.moved", { sessionID: "ses_1", location: { directory: "/b" }, projectID: "p" });
  assert.equal(ownerOfChild(w.state, child), b);
  w.step("ses_c", "msg_1");
  await w.run(a, MIN);
  assert.deepEqual([a.sent.length, b.sent.length], [1, 1]);
  assert.equal(child.settings.silence, MIN);

  // Settings the parent gave stay when the owner changes; the others follow the new owner.
  await toolCall(w.state, w.io, b, { id: "ses_c", loop: "off" }, "ses_1");
  w.event("session.moved", { sessionID: "ses_1", location: { directory: "/a" }, projectID: "p" });
  await w.run(a, TICK);
  assert.deepEqual(child.settings, { silence: 15 * MIN, loop: false });

  // Nobody at the parent's location: the subagent waits.
  w.event("session.moved", { sessionID: "ses_1", location: { directory: "/nowhere" }, projectID: "p" });
  const clock = child.clock;
  await w.run(a, 30 * MIN);
  assert.equal(child.clock, clock);
});

test("subagent: progress that comes while the report is being prepared takes it back", async () => {
  const { w, a } = await withChild();
  w.step("ses_c", "msg_1");
  await w.run(a, 14.5 * MIN);
  w.getGate = deferred();
  w.advance(TICK);
  const running = tick(w.state, w.io, a);
  await settle();
  w.step("ses_c", "msg_2");
  w.getGate.resolve();
  w.getGate = null;
  await running;
  assert.equal(a.sent.length, 0);
  assert.equal(w.state.children.get("ses_c").episode.reports, 0, "nothing was counted");

  // A loop that goes on meanwhile is still the same loop: its report goes out.
  const looping = await withChild();
  let n = 0;
  const poll = () => {
    const m = `msg_${++n}`;
    looping.w.step("ses_c", m);
    looping.w.call("ses_c", m, `call_${n}`, "read", { path: "/status" });
    looping.w.result("ses_c", m, `call_${n}`, "pending");
  };
  for (let i = 0; i < 4; i++) {
    poll();
    await looping.w.run(looping.a, 1.5 * MIN);
  }
  assert.equal(looping.a.sent.length, 0, "four calls");
  looping.w.getGate = deferred();
  looping.w.advance(TICK);
  poll();
  const pass = tick(looping.w.state, looping.w.io, looping.a);
  await settle();
  poll();
  looping.w.getGate.resolve();
  looping.w.getGate = null;
  await pass;
  assert.equal(looping.a.sent.length, 1);
  assert.match(looping.a.sent[0].text, /possible loop: the same call 6 times/);
});

test("subagent: reports about subagents and about commands of a parent share its budget", async () => {
  const { w, a } = await withChild({ maxWakes: 2, maxReports: 1 });
  w.shell("sh_1", { pid: 100 }); // the parent's own command
  await w.run(a, 5 * MIN);
  assert.equal(a.sent.length, 1);
  assert.match(a.sent[0].text, /^\[watchdog\] sh_1: no output/);
  await w.run(a, 10 * MIN);
  assert.equal(a.sent.length, 2);
  assert.match(
    a.sent[1].text,
    /^\[watchdog\] subagent ses_c[\s\S]*last of 2 stall reports allowed for this session in 24h/,
  );

  w.subagent("ses_d");
  await settle();
  w.turn("ses_d");
  await w.run(a, 30 * MIN);
  assert.equal(a.sent.length, 2, "the budget is spent");
  assert.match(await toolCall(w.state, w.io, a, { id: "ses_d", snooze: "1m" }, "ses_1"), /snoozed, check in 1m/);
  await w.run(a, MIN);
  assert.equal(a.sent.length, 3, "the check the parent asked for is never refused");
  assert.match(a.sent[2].text, /subagent ses_d/);
});

test("subagent: one message with the parent's own commands, and never more than its size", async () => {
  const together = await withChild();
  together.w.shell("sh_1", { pid: 100, command: "# watchdog: silence=15m\n./job.sh" });
  await together.w.run(together.a, 15 * MIN);
  assert.equal(together.a.sent.length, 1);
  assert.match(together.a.sent[0].text, /^\[watchdog\] sh_1: no output for 15m[\s\S]*\n\n\[watchdog\] subagent ses_c /);

  const { w, a } = await started({ maxWakes: 0 });
  for (let i = 0; i < 25; i++) w.subagent(`ses_c${i}`, { agent: "a".repeat(100), title: "я".repeat(300) });
  await settle();
  for (let i = 0; i < 25; i++) {
    w.turn(`ses_c${i}`);
    w.call(`ses_c${i}`, "msg_1", "call_1", "shell", { command: "ж".repeat(500) });
  }
  for (let i = 0; i < 10; i++)
    w.shell(`sh_${i}`, { pid: 1000 + i, command: `# watchdog: silence=15m\n./job-${"я".repeat(300)}.sh` });
  await w.run(a, 15 * MIN);
  assert.equal(a.sent.length, 1);
  const size = Buffer.byteLength(a.sent[0].text, "utf8");
  assert.ok(size <= 6000, `${size} bytes`);
  assert.match(a.sent[0].text, /Not shown, see the watchdog tool: also due: [^\n]*ses_c\d+/);
  assert.doesNotMatch(a.sent[0].text, /�/);
});

test("subagent: the tool, for the direct subagents of the calling session only", async () => {
  const { w, a } = await withChild();
  w.session("ses_2");
  w.subagent("ses_x", { parentID: "ses_2" });
  await settle();
  w.turn("ses_x");
  w.step("ses_c", "msg_1");
  await w.run(a, MIN);
  const list = await toolCall(w.state, w.io, a, {}, "ses_1");
  assert.match(
    list,
    /^ses_c: subagent \(general, «probe»\): running 1m, last activity: the model started answering, 1m ago\n {2}settings: silence=15m loop=on$/,
  );
  assert.doesNotMatch(list, /ses_x/);
  assert.match(
    await toolCall(w.state, w.io, a, { id: "ses_x" }, "ses_1"),
    /^ses_x is not a watched subagent of this session/,
  );
  assert.match(await toolCall(w.state, w.io, a, { id: "ses_x", off: true }, "ses_1"), /not a watched subagent/);
  assert.equal(w.state.children.has("ses_x"), true);
  assert.match(
    await toolCall(w.state, w.io, a, { silence: "1m" }, "ses_1"),
    /^Nothing was changed: give the id of the command \(sh_…\) or subagent \(ses_…\)/,
  );

  const child = w.state.children.get("ses_c");
  assert.match(
    await toolCall(w.state, w.io, a, { id: "ses_c", silence: "30m" }, "ses_1"),
    /settings: silence=30m loop=on/,
  );
  const rev = child.rev;
  // All or nothing.
  assert.match(
    await toolCall(w.state, w.io, a, { id: "ses_c", silence: "1h", killRuntime: "1h", report: "5m" }, "ses_1"),
    /^Nothing was changed: killRuntime is for shell commands; a subagent takes silence, loop \(on or off\), snooze and off; report is for shell commands/,
  );
  assert.match(
    await toolCall(w.state, w.io, a, { id: "ses_c", loop: "shape" }, "ses_1"),
    /^Nothing was changed: loop of a subagent must be on or off, not "shape"/,
  );
  assert.match(
    await toolCall(w.state, w.io, a, { id: "ses_c", bogus: 1, off: true }, "ses_1"),
    /^Nothing was changed: unknown field "bogus"/,
  );
  assert.match(await toolCall(w.state, w.io, a, { id: "ses_c", off: "yes" }, "ses_1"), /off must be true or false/);
  assert.deepEqual([child.settings.silence, child.rev, w.state.children.has("ses_c")], [30 * MIN, rev, true]);

  // A snooze: nothing until then, then one check.
  assert.match(await toolCall(w.state, w.io, a, { id: "ses_c", snooze: "40m" }, "ses_1"), /snoozed, check in 40m/);
  const toParent = () => a.sent.filter((message) => message.sessionID === "ses_1");
  await w.run(a, 39.5 * MIN);
  assert.equal(toParent().length, 0);
  await w.run(a, TICK);
  assert.equal(toParent().length, 1);
  assert.equal(
    a.sent.filter((message) => message.sessionID === "ses_2" && /subagent ses_x/.test(message.text)).length,
    1,
    "ses_x goes to its own parent",
  );

  // Off: until the server restarts, whatever it does.
  assert.match(
    await toolCall(w.state, w.io, a, { id: "ses_c", off: true }, "ses_1"),
    /^Stopped watching subagent ses_c until the server restarts/,
  );
  w.step("ses_c", "msg_9");
  w.event("session.created", {
    sessionID: "ses_c",
    parentID: "ses_1",
    agent: "general",
    title: "probe",
    location: { directory: "/a" },
  });
  await settle();
  assert.equal(w.state.children.has("ses_c"), false);
  await w.run(a, 60 * MIN);
  assert.equal(toParent().length, 1);
});

test("subagent: subagents: false leaves them alone, and nothing is asked about them", async () => {
  const { w, a } = await started({ subagents: false });
  w.subagent("ses_c");
  await settle();
  w.gets.length = 0;
  w.turn("ses_c");
  w.step("ses_c", "msg_1");
  await settle();
  assert.deepEqual([w.state.children.size, w.state.lookups.size, w.gets.length], [0, 0, 0]);
  await w.run(a, 60 * MIN);
  assert.equal(a.sent.length, 0);
});

// --- After review 1 ----------------------------------------------------------------------------------

test("after review 1: a report counts only when it went out; what did not fit comes next, first", async () => {
  const { w, a } = await started({ maxWakes: 0, maxReports: 1 });
  for (let i = 0; i < 30; i++) w.subagent(`ses_c${i}`, { agent: "a".repeat(60), title: "я".repeat(300) });
  await settle();
  for (let i = 0; i < 30; i++) {
    w.turn(`ses_c${i}`);
    w.call(`ses_c${i}`, "msg_1", "call_1", "shell", { command: "ж".repeat(500) });
  }
  for (let i = 0; i < 10; i++) {
    w.shell(`sh_${i}`, { pid: 1000 + i, command: `# watchdog: silence=15m\n./job-${"я".repeat(300)}.sh` });
    w.print(`sh_${i}`, Array.from({ length: 40 }, (_, n) => `${n} ${"ж".repeat(180)}\n`).join(""));
  }
  await w.run(a, 15 * MIN);
  await w.run(a, 20 * TICK);
  const told = new Map();
  for (const message of a.sent) {
    assert.ok(Buffer.byteLength(message.text) <= 6000);
    for (const [, id] of message.text.matchAll(/^\[watchdog\] (?:subagent )?((?:ses_c|sh_)\d+)[ :]/gm))
      told.set(id, (told.get(id) ?? 0) + 1);
  }
  assert.equal(told.size, 40, `every one was reported in full: ${[...told.keys()].join(" ")}`);
  assert.ok(
    [...told.values()].every((count) => count === 1),
    "and once: maxReports is 1",
  );
  assert.ok(a.sent.length > 2, "in several messages");
});

test("after review 1: a late answer that a subagent is idle does not end a turn that started meanwhile", async () => {
  const { w, a } = await withChild();
  w.step("ses_c", "msg_1");
  await w.run(a, 14.5 * MIN);
  w.getGate = deferred();
  w.advance(TICK);
  const running = tick(w.state, w.io, a);
  await settle();
  // While the server is being asked: the turn ends (that is what the answer will say), a new one starts.
  w.done("ses_c");
  w.sessions.get("ses_c").time = { busy: 2, idle: 3 };
  w.turn("ses_c");
  w.call("ses_c", "msg_2", "call_1", "shell", { command: "make build" });
  w.getGate.resolve();
  w.getGate = null;
  await running;
  const child = w.state.children.get("ses_c");
  assert.deepEqual([child.phase, child.calls.size, a.sent.length], ["running", 1, 0]);
  w.sessions.get("ses_c").time = { busy: 4, idle: 3 };
  await w.run(a, 15 * MIN);
  assert.equal(a.sent.length, 1, "the new turn is watched");
  assert.match(a.sent[0].text, /Last activity: shell "make build" started 15m ago/);
});

test("after review 1: among instances of one directory, the one of the parent's workspace owns the subagent", async () => {
  const w = world();
  const wsA = w.instance("/a", {}, "ws_A");
  const wsB = w.instance("/a", { subagents: false }, "ws_B");
  w.session("ses_1");
  await tick(w.state, w.io, wsA);
  w.subagent("ses_c", { workspace: "ws_A" });
  await settle();
  w.turn("ses_c");
  await w.run(wsA, 15 * MIN);
  assert.deepEqual([wsA.sent.length, wsB.sent.length], [1, 0]);

  // Found by its events: their location tells the workspace.
  w.subagent("ses_d", { workspace: "ws_A", announce: false });
  w.event("session.execution.started", { sessionID: "ses_d" }, { location: { directory: "/a", workspaceID: "ws_A" } });
  await settle();
  assert.equal(ownerOfChild(w.state, w.state.children.get("ses_d")), wsA);

  // Nothing tells the workspace: an instance there that watches subagents.
  const v = world();
  const first = v.instance("/a", {}, "ws_A");
  v.instance("/a", { subagents: false }, "ws_B");
  v.session("ses_1");
  v.subagent("ses_c", { announce: false });
  v.turn("ses_c");
  await settle();
  assert.equal(ownerOfChild(v.state, v.state.children.get("ses_c")), first);
});

test("after review 1: a parent that could not be asked is asked again; until then nobody owns the subagent", async () => {
  const w = world();
  const p = w.instance("/p");
  const c = w.instance("/c");
  w.session("ses_1", undefined, "/p");
  await tick(w.state, w.io, p);
  w.getFailsFor.add("ses_1");
  w.subagent("ses_c", { dir: "/c" });
  await settle();
  w.turn("ses_c");
  const child = w.state.children.get("ses_c");
  assert.equal(child.parentDir, null, "not taken to be where the subagent is");
  await w.run(p, 20 * MIN);
  assert.equal(p.sent.length + c.sent.length, 0);
  const asked = w.gets.filter((id) => id === "ses_1").length;
  assert.ok(asked >= 3 && asked <= 8, `asked again, less and less often: ${asked}`);
  w.getFailsFor.delete("ses_1");
  await w.run(p, 5 * MIN);
  assert.equal(child.parentDir, "/p");
  await w.run(p, 15 * MIN);
  assert.deepEqual([p.sent.length, c.sent.length], [1, 0]);

  // The same for one found by its events.
  const v = world();
  const vp = v.instance("/p");
  v.instance("/c");
  v.session("ses_1", undefined, "/p");
  v.getFailsFor.add("ses_1");
  v.subagent("ses_c", { dir: "/c", announce: false });
  v.turn("ses_c");
  await settle();
  const found = v.state.children.get("ses_c");
  assert.deepEqual([found?.parentDir, found?.phase], [null, "running"]);
  v.getFailsFor.delete("ses_1");
  await v.run(vp, MIN);
  assert.equal(found.parentDir, "/p");
});

test("after review 1: a parent that moves while its report is prepared is reported by its new owner only", async () => {
  const w = world();
  const a = w.instance("/a");
  const b = w.instance("/b", { subagentSilence: "1h" });
  w.session("ses_1");
  await tick(w.state, w.io, a);
  w.subagent("ses_c");
  await settle();
  w.turn("ses_c");
  await w.run(a, 14.5 * MIN);
  w.getGate = deferred();
  w.advance(TICK);
  const running = tick(w.state, w.io, a);
  await settle();
  w.event("session.moved", { sessionID: "ses_1", location: { directory: "/b" }, projectID: "p" });
  w.getGate.resolve();
  w.getGate = null;
  await running;
  assert.deepEqual([a.sent.length, b.sent.length], [0, 0]);
  await w.run(a, 30 * MIN);
  assert.deepEqual([a.sent.length, b.sent.length], [0, 0], "the new owner's silence is an hour");
});

test("after review 1: a pass that is running when 0.1.x appears sends and stops nothing more", async () => {
  const { w, a } = await started();
  w.shell("sh_1", { pid: 100 });
  await w.run(a, 4.5 * MIN);
  w.getGate = deferred();
  w.advance(TICK);
  const running = tick(w.state, w.io, a);
  await settle();
  globalThis[LEGACY_KEY] = { instances: new Set([{ disposed: false }]) };
  try {
    w.getGate.resolve();
    w.getGate = null;
    await running;
    assert.equal(a.sent.length, 0);
    assert.equal(w.warnings.length, 1);
  } finally {
    delete globalThis[LEGACY_KEY];
  }

  // A kill decided in a pass that finds 0.1.x back when its reading of the output is done.
  const k = await started();
  k.w.shell("sh_1", { pid: 100, command: KILL_COMMAND });
  await k.w.run(k.a, 1.5 * MIN);
  k.w.statGate = deferred();
  const gate = k.w.statGate;
  k.w.advance(TICK);
  const pass = tick(k.w.state, k.w.io, k.a);
  await settle();
  globalThis[LEGACY_KEY] = { instances: new Set([{ disposed: false }]) };
  try {
    gate.resolve();
    await pass;
    await settle();
    assert.deepEqual(k.w.stops, []);
  } finally {
    delete globalThis[LEGACY_KEY];
  }
});

test("after review 1: discovery is bounded: a few lookups at a time, a bounded number waiting", async () => {
  const { w, a } = await started();
  let inFlight = 0;
  let most = 0;
  const gate = deferred();
  const get = a.ctx.session.get;
  a.ctx.session.get = async (input) => {
    inFlight += 1;
    most = Math.max(most, inFlight);
    try {
      await gate.promise;
      return await get(input);
    } finally {
      inFlight -= 1;
    }
  };
  for (let i = 0; i < 3000; i++) w.step(`ses_top${i}`, "msg_1");
  await settle();
  assert.ok(most <= 4, `${most} at a time`);
  assert.ok(w.state.lookups.size <= 200, `${w.state.lookups.size} waiting`);
  gate.resolve();
  for (let i = 0; i < 20; i++) await settle();
  assert.equal(w.state.lookups.size, 0);
  assert.ok(most <= 4);
  // A subagent among the crowd is found by its next event.
  w.subagent("ses_c", { announce: false });
  w.turn("ses_c");
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(w.state.children.get("ses_c")?.phase, "running");
});

// --- After review 2 ----------------------------------------------------------------------------------

/** Holds every session lookup of an instance until released, and counts how many wait at once. */
function holdLookups(inst, { fail = false } = {}) {
  const hold = { inFlight: 0, most: 0, asked: [], gate: deferred() };
  const get = inst.ctx.session.get;
  inst.ctx.session.get = async (input) => {
    hold.inFlight += 1;
    hold.most = Math.max(hold.most, hold.inFlight);
    hold.asked.push(input.sessionID);
    try {
      await hold.gate.promise;
      if (fail) throw new Error("server unavailable");
      return await get(input);
    } finally {
      hold.inFlight -= 1;
    }
  };
  return hold;
}

const drain = async () => {
  for (let i = 0; i < 30; i++) await settle();
};

test("after review 2: a parent's message goes out through the instance of where the parent is now", async () => {
  const w = world();
  const a = w.instance("/a", { resume: false, maxWakes: 1 });
  const b = w.instance("/b");
  w.session("ses_1");
  await tick(w.state, w.io, a);
  w.shell("sh_1", { pid: 100, command: "# watchdog: silence=15m\n./job.sh" }); // stays with /a
  w.subagent("ses_c");
  await settle();
  w.turn("ses_c");
  w.event("session.moved", { sessionID: "ses_1", location: { directory: "/b" }, projectID: "p" });
  await w.run(a, 15 * MIN);
  assert.equal(a.sent.length, 0);
  assert.equal(b.sent.length, 1);
  assert.equal(b.sent[0].resume, true, "the parent's location decides whether it is woken");
  assert.match(b.sent[0].text, /^\[watchdog\] sh_1: [\s\S]*\n\n\[watchdog\] subagent ses_c /);
  assert.doesNotMatch(b.sent[0].text, /last of 1 stall reports/, "and its budget");
});

test("after review 2: the workspace of a parent is taken only from what is known of the parent itself", async () => {
  // Created in ws_A, moved to ws_B before its parent was found: ws_B is not taken for the parent's.
  const w = world();
  const wsA = w.instance("/a", {}, "ws_A");
  w.instance("/a", { subagents: false }, "ws_B");
  w.session("ses_1");
  w.getGate = deferred();
  w.subagent("ses_c", { workspace: "ws_A" });
  w.event("session.moved", { sessionID: "ses_c", location: { directory: "/a", workspaceID: "ws_B" }, projectID: "p" });
  w.getGate.resolve();
  w.getGate = null;
  await drain();
  const moved = w.state.children.get("ses_c");
  assert.deepEqual([moved.parentDir, moved.parentWorkspace, ownerOfChild(w.state, moved)], ["/a", undefined, wsA]);

  // Found by its events after it moved: the same.
  w.subagent("ses_d", { announce: false });
  w.event("session.execution.started", { sessionID: "ses_d" }, { location: { directory: "/a", workspaceID: "ws_B" } });
  await drain();
  const found = w.state.children.get("ses_d");
  assert.deepEqual([found.parentWorkspace, ownerOfChild(w.state, found)], [undefined, wsA]);

  // Both workspaces watch subagents: what the parent's own events say decides, not where the child is.
  const v = world();
  const vA = v.instance("/a", {}, "ws_A");
  const vB = v.instance("/a", {}, "ws_B");
  v.session("ses_1");
  v.subagent("ses_c", { workspace: "ws_B" });
  await drain();
  const child = v.state.children.get("ses_c");
  assert.equal(child.parentWorkspace, undefined, "nothing is known of the parent's workspace");
  assert.equal(ownerOfChild(v.state, child), vB, "an instance of its directory that watches subagents");
  v.event(
    "session.step.started",
    { sessionID: "ses_1", assistantMessageID: "msg_p" },
    { location: { directory: "/a", workspaceID: "ws_A" } },
  );
  assert.deepEqual([child.parentWorkspace, ownerOfChild(v.state, child)], ["ws_A", vA]);
  // A child found after that knows it from the start.
  v.subagent("ses_e", { workspace: "ws_B" });
  await drain();
  assert.equal(ownerOfChild(v.state, v.state.children.get("ses_e")), vA);
});

test("after review 2: looking for parents keeps to the same limits, once per parent", async () => {
  const { w, a } = await started();
  const hold = holdLookups(a);
  for (let i = 0; i < 3000; i++) {
    w.event("session.created", {
      sessionID: `ses_k${i}`,
      parentID: `ses_p${i}`,
      agent: "general",
      title: "t",
      location: { directory: "/a" },
    });
  }
  for (let i = 0; i < 50; i++) {
    w.subagent(`ses_m${i}`, { parentID: "ses_1" });
  }
  await settle();
  assert.ok(hold.most <= 4, `${hold.most} at a time`);
  assert.ok(w.state.children.size <= 1000);
  hold.gate.resolve();
  await drain();
  assert.ok(hold.most <= 4, `${hold.most} at a time`);
  assert.ok(hold.asked.length <= 1010, `${hold.asked.length} asked: parents of children that were dropped are not`);
  assert.equal(hold.asked.filter((id) => id === "ses_1").length, 1, "one request for fifty children of one parent");
  assert.ok(w.state.children.get("ses_m49").parentDir === "/a");

  // A server that does not answer: the parents are asked again a few at a time, not all at once.
  const down = await started();
  const failing = holdLookups(down.a, { fail: true });
  for (let i = 0; i < 100; i++) down.w.subagent(`ses_c${i}`, { parentID: `ses_q${i}` });
  failing.gate.resolve();
  await drain();
  for (let i = 0; i < 10; i++) {
    failing.gate = deferred();
    await down.w.run(down.a, 5 * MIN);
    await settle();
    assert.ok(failing.most <= 4, `${failing.most} at a time`);
    failing.gate.resolve();
    await drain();
  }
  assert.ok(failing.asked.length > 100, "they were asked again");
});

test("after review 2: lookups that were taken back leave nothing waiting behind", async () => {
  const { w, a } = await started();
  holdLookups(a); // never answered here
  const waiting = () => w.state.lookupQueue.length ?? w.state.lookupQueue.size;
  for (let i = 0; i < 3000; i++) {
    w.step(`ses_u${i}`, "msg_1");
    w.event("session.deleted", { sessionID: `ses_u${i}` });
  }
  assert.ok(waiting() <= 200, `${waiting()} waiting after deletions`);
  for (let i = 0; i < 3000; i++) {
    w.step(`ses_v${i}`, "msg_1");
    w.event("session.created", {
      sessionID: `ses_v${i}`,
      parentID: "ses_1",
      agent: "general",
      title: "t",
      location: { directory: "/a" },
    });
  }
  assert.ok(waiting() <= 201, `${waiting()} waiting after creations`);
});

// --- After review 3 ----------------------------------------------------------------------------------

test("after review 3: a late copy or an older event does not take a parent back to where it was", async () => {
  const w = world();
  const a = w.instance("/a");
  const b = w.instance("/b", { subagents: false });
  w.session("ses_1");
  await tick(w.state, w.io, a);
  const parentCreated = w.event(
    "session.created",
    { sessionID: "ses_1", agent: "build", title: "p", location: { directory: "/a" } },
    { location: { directory: "/a" } },
  );
  const parentStep = w.event(
    "session.step.started",
    { sessionID: "ses_1", assistantMessageID: "msg_p1" },
    { location: { directory: "/a" } },
  );
  w.subagent("ses_c");
  await settle();
  w.turn("ses_c");
  const child = w.state.children.get("ses_c");
  assert.equal(ownerOfChild(w.state, child), a);
  const moved = {
    id: "evt_moved",
    created: 2000,
    type: "session.moved",
    data: { sessionID: "ses_1", location: { directory: "/b" }, projectID: "p" },
  };
  handleEvent(w.state, w.io, moved, a);
  assert.equal(ownerOfChild(w.state, child), null, "/b does not watch subagents");

  // The stream of the other instance brings its copies late, in their order: until its copy of the
  // move arrives, the parent must not be taken back to /a.
  handleEvent(w.state, w.io, parentCreated, b);
  handleEvent(w.state, w.io, parentStep, b);
  assert.deepEqual([child.parentDir, ownerOfChild(w.state, child)], ["/b", null]);
  await w.run(a, 15.5 * MIN);
  assert.deepEqual([a.sent.length, b.sent.length], [0, 0]);
  handleEvent(w.state, w.io, moved, b);
  assert.equal(child.parentDir, "/b");
  // An event made before the move, seen for the first time only now, is old news as well.
  handleEvent(
    w.state,
    w.io,
    {
      id: "evt_old",
      created: 1000,
      type: "session.step.ended",
      location: { directory: "/a" },
      data: { sessionID: "ses_1", assistantMessageID: "msg_p1" },
    },
    b,
  );
  assert.equal(child.parentDir, "/b");
  await w.run(a, 30 * MIN);
  assert.deepEqual([a.sent.length, b.sent.length], [0, 0], "subagents are not watched where the parent is");
  // A newer one moves it, as it should.
  handleEvent(
    w.state,
    w.io,
    {
      id: "evt_new",
      created: 3000,
      type: "session.step.started",
      location: { directory: "/a" },
      data: { sessionID: "ses_1", assistantMessageID: "msg_p2" },
    },
    a,
  );
  assert.equal(child.parentDir, "/a");
});

test("after review 3: when the session moves while its message is prepared, the message waits for the instance of where it is", async () => {
  const w = world();
  const a = w.instance("/a", { resume: false, maxWakes: 1 });
  const b = w.instance("/b");
  w.session("ses_1");
  await tick(w.state, w.io, a);
  w.event(
    "session.step.started",
    { sessionID: "ses_1", assistantMessageID: "msg_p1" },
    { location: { directory: "/a" } },
  );
  await settle();
  w.shell("sh_1", { pid: 100 }); // the session's own command, decided on by /a
  await w.run(a, 4.5 * MIN);
  w.getGate = deferred();
  w.advance(TICK);
  const running = tick(w.state, w.io, a);
  await settle();
  w.event("session.moved", { sessionID: "ses_1", location: { directory: "/b" }, projectID: "p" });
  w.getGate.resolve();
  w.getGate = null;
  await running;
  assert.deepEqual([a.sent.length, b.sent.length], [0, 0], "nothing went out through /a");
  assert.equal(w.state.shells.get("sh_1").episode.reports, 0, "and nothing was counted");
  await w.run(a, TICK);
  assert.deepEqual([a.sent.length, b.sent.length], [0, 1]);
  assert.equal(b.sent[0].resume, true);
  assert.match(b.sent[0].text, /^\[watchdog\] sh_1: no output for 5m/);
  assert.doesNotMatch(b.sent[0].text, /last of 1 stall reports/);
});

// --- After review 5 ----------------------------------------------------------------------------------
//
// Whether a session is archived is not kept: it is read from the server when a report is about to go
// out, about the parent and about the subagent, and an archived one gets nothing, counted nowhere.

test("after review 5: no report about a subagent goes out while its parent is archived, nor counts; restored, it does", async () => {
  const { w, a, child } = await withChild({ maxWakes: 1 });
  w.step("ses_c", "msg_1");
  const parent = w.sessions.get("ses_1");
  parent.time.archived = 5;
  await w.run(a, 40 * MIN);
  assert.equal(a.sent.length, 0);
  assert.deepEqual(
    [child.episode.reports, w.state.sessions.get("ses_1")?.wakes.length ?? 0],
    [0, 0],
    "neither maxReports nor maxWakes was touched",
  );
  delete parent.time.archived;
  await w.run(a, TICK);
  assert.equal(a.sent.length, 1, "at the next pass after it was restored");
  assert.match(a.sent[0].text, /^\[watchdog\] subagent ses_c[^\n]*: no observed progress for 40m/);
  assert.match(a.sent[0].text, /last of 1 stall reports/, "the budget was whole");
});

test("after review 5: no report about an archived subagent goes out; it is not forgotten", async () => {
  const { w, a, child } = await withChild();
  w.step("ses_c", "msg_1");
  w.sessions.get("ses_c").time.archived = 5;
  await w.run(a, 30 * MIN);
  assert.deepEqual([a.sent.length, child.episode.reports, w.state.children.get("ses_c")], [0, 0, child]);
  delete w.sessions.get("ses_c").time.archived;
  await w.run(a, TICK);
  assert.equal(a.sent.length, 1);
});

test("after review 5: an old answer that the parent was archived holds nothing back once it is restored", async () => {
  // The lookup of the parent answers with what it was while a restoring went on.
  const w = world();
  const a = w.instance("/a");
  w.session("ses_1");
  await tick(w.state, w.io, a);
  w.getGate = deferred();
  w.subagent("ses_c");
  w.event("session.unarchived", { sessionID: "ses_1" });
  w.sessions.get("ses_1").time.archived = 5;
  w.getGate.resolve();
  w.getGate = null;
  await drain();
  delete w.sessions.get("ses_1").time.archived;
  w.turn("ses_c");
  await w.run(a, 15 * MIN);
  assert.equal(a.sent.length, 1, "the subagent is watched and reported");
});

test("after review 5: a parent or a subagent archived while the report is prepared gets nothing, and nothing is counted", async () => {
  for (const archive of ["ses_1", "ses_c"]) {
    const { w, a, child } = await withChild();
    w.step("ses_c", "msg_1");
    await w.run(a, 14.5 * MIN);
    w.getGate = deferred();
    w.advance(TICK);
    const running = tick(w.state, w.io, a);
    await settle();
    w.event("session.archived", { sessionID: archive });
    w.sessions.get(archive).time.archived = 5;
    w.getGate.resolve();
    w.getGate = null;
    await running;
    assert.deepEqual([a.sent.length, child.episode.reports], [0, 0], archive);
    delete w.sessions.get(archive).time.archived;
    w.event("session.unarchived", { sessionID: archive });
    await w.run(a, TICK);
    assert.equal(a.sent.length, 1, `${archive}: restored, the stall is reported at the next pass`);
  }
});

// Every call to the server has this deadline (API_TIMEOUT in watchdog.js).
const API_TIMEOUT = 10_000;

/**
 * A pass whose call to the server does not answer, on fake timers: it waits until the deadline and
 * not a moment longer. Returns the gate that holds the answer back.
 */
async function hungPass(t, w, a) {
  w.getGate = deferred();
  w.advance(TICK);
  const asked = w.gets.length;
  let finished = false;
  const pass = tick(w.state, w.io, a).then((result) => {
    finished = true;
    return result;
  });
  await settle();
  assert.deepEqual(w.gets.slice(asked), ["ses_1"], "the session is asked about");
  t.mock.timers.tick(API_TIMEOUT - 1);
  await settle();
  assert.equal(finished, false, "the pass waits for the answer until the deadline");
  t.mock.timers.tick(1);
  assert.equal(await pass, true, "and then ends");
  assert.equal(w.state.lock, null, "letting go of the lock");
  const gate = w.getGate;
  w.getGate = null;
  return gate;
}

test("a call to the server that does not answer is given up at its deadline; a late answer changes nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const unhandled = [];
  const onUnhandled = (reason) => void unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const { w, a } = await started();
  w.shell("sh_1", { pid: 100 });
  await w.run(a, 4.5 * MIN);
  const late = await hungPass(t, w, a);
  assert.deepEqual(
    w.logs.filter((entry) => entry.kind === "session-error").map((entry) => entry.error),
    ["timed out"],
  );
  assert.equal(a.sent.length, 0, "nothing goes out without the answer");

  // The answer comes after all: it is not acted on.
  late.resolve();
  await settle();
  assert.equal(a.sent.length, 0);

  // Nothing was counted: the next pass asks again, and the report goes out.
  await w.run(a, TICK);
  assert.equal(a.sent.length, 1);
  // A call that answered leaves no deadline behind: running every timer does not move the clock.
  const now = Date.now();
  t.mock.timers.runAll();
  assert.equal(Date.now(), now, "no timer of an answered call is left");

  // A late failure is no unhandled rejection either. (The next report is due 10 minutes after the first.)
  await w.run(a, 9.5 * MIN);
  const failing = await hungPass(t, w, a);
  w.getFails = true;
  failing.resolve();
  await settle();
  await settle();
  assert.deepEqual(unhandled, []);
  assert.equal(w.logs.filter((entry) => entry.kind === "session-error").length, 2);
});

test("a delivery that fails is logged with its session and stack; the other sessions still get theirs", async () => {
  const { w, a } = await started();
  w.session("ses_2");
  const broken = w.session("ses_3");
  // Reading the session's times throws: something no part of the delivery expects.
  Object.defineProperty(broken, "time", {
    get() {
      throw new Error("a session that cannot be read");
    },
  });
  for (const [index, sessionID] of ["ses_1", "ses_2", "ses_3"].entries()) {
    w.shell(`sh_${index + 1}`, { sessionID, pid: 100 + index });
  }
  await w.run(a, 5 * MIN);
  assert.deepEqual(a.sent.map((message) => message.sessionID).sort(), ["ses_1", "ses_2"]);
  const errors = w.logs.filter((entry) => entry.kind === "deliver-error");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].sessionID, "ses_3");
  assert.match(errors[0].error, /^Error: a session that cannot be read\n\s+at /);
});
