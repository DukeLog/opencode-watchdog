import assert from "node:assert/strict";
import { test } from "node:test";
import { OPTION_DEFAULTS, SETTING_DEFAULTS } from "../src/settings.js";
import { splitLines } from "../src/text.js";
import { addTag } from "../src/guard.js";
import {
  absorb,
  applySettings,
  assess,
  commit,
  createMemory,
  createRecord,
  decide,
  feed,
  killReason,
  learnedOf,
  reportBlock,
  setObserve,
  shapeOf,
  shortCommand,
  statusBlock,
  tailLines,
  taint,
  thresholdOf,
} from "../src/core.js";

const size = (text) => Buffer.byteLength(text, "utf8");

const MIN = 60_000;
const TAG = "0a1b2c3d-1111-2222-3333-444455556666";

/** A watched command; with a tag it also has its guard, as after the first pass. */
function record(settings = {}, extra = {}) {
  const rec = createRecord(
    {
      id: "sh_1",
      sessionID: "ses_1",
      pid: 4242,
      file: "/out",
      command: "./job.sh",
      dir: "/p",
      workspace: null,
      startedWall: 1_000_000,
      ...extra,
    },
    { ...SETTING_DEFAULTS, ...settings },
  );
  if (rec.tag) rec.bound = true;
  return rec;
}

/** Moves the record's clock and feeds it output, the way a tick does. */
function pass(rec, ms, lines = null) {
  rec.clock += ms;
  absorb(rec, { grew: lines !== null, lines: lines ?? [], sampled: false });
}

test("output lines: ANSI, carriage returns, shapes", () => {
  assert.deepEqual(splitLines("a\r\n\x1b[32mb\x1b[0m\n\n10%\r20%\rdone\n"), ["a", "b", "10%", "20%", "done"]);
  assert.equal(shapeOf("[12:00:05] attempt 17 of 30 failed"), shapeOf("[12:00:10] attempt 18 of 30 failed"));
  assert.equal(
    shapeOf("job 3f9a1c2e-0000-4000-8000-123456789abc done"),
    shapeOf("job 11111111-2222-4333-8444-555555555555 done"),
  );
  assert.notEqual(shapeOf("upload ok"), shapeOf("upload failed"));
});

test("novelty memory: the lines of a running loop are never evicted", () => {
  const memory = createMemory();
  const loop = ["waiting for server", "retrying"];
  assert.equal(feed(memory, loop, 8).novelExact, 2);
  for (let round = 0; round < 50; round++) {
    const noise = Array.from({ length: 3 }, (_, i) => `unique ${round}-${i}`);
    assert.equal(feed(memory, [...loop, ...noise], 8).novelExact, 3, "only the unique lines are new");
  }
  assert.ok(memory.exact.size <= 8);
});

test("silent command: first report at the threshold, then backoff, then quiet", () => {
  const rec = record();
  pass(rec, 4 * MIN);
  assert.equal(decide(rec).stall, false);
  pass(rec, MIN);
  let decision = decide(rec);
  assert.equal(decision.view.state, "silent");
  assert.equal(decision.stall, true);
  assert.deepEqual(commit(rec, decision), { final: false, nextIn: 10 * MIN });

  pass(rec, 9 * MIN);
  assert.equal(decide(rec).stall, false, "backoff: 10m after the first");
  pass(rec, MIN);
  assert.equal(commit(rec, decide(rec)).nextIn, 20 * MIN);
  pass(rec, 20 * MIN);
  assert.equal(commit(rec, decide(rec)).nextIn, 40 * MIN);
  pass(rec, 40 * MIN);
  decision = decide(rec);
  assert.equal(decision.stall, true);
  assert.deepEqual(commit(rec, decision), { final: true, nextIn: null }, "fourth report is the last");
  pass(rec, 600 * MIN);
  assert.equal(decide(rec).stall, false, "muted until the output changes");

  pass(rec, MIN, ["finally something new"]);
  assert.equal(assess(rec).state, "active");
  pass(rec, 5 * MIN);
  assert.equal(decide(rec).stall, true, "a new stall is a new episode");
});

test("backoff is capped by maxInterval", () => {
  const rec = record();
  const options = { ...OPTION_DEFAULTS, maxReports: 10, maxInterval: 15 * MIN };
  pass(rec, 5 * MIN);
  assert.equal(commit(rec, decide(rec, options), options).nextIn, 10 * MIN);
  pass(rec, 10 * MIN);
  assert.equal(commit(rec, decide(rec, options), options).nextIn, 15 * MIN);
});

test("loop=exact: identical output is a stall, a new line is progress", () => {
  const rec = record();
  for (let i = 0; i < 12; i++) pass(rec, 30_000, ["waiting for server"]);
  const decision = decide(rec);
  assert.equal(decision.view.state, "repeating");
  assert.equal(decision.stall, true);
  const text = reportBlock({ rec, decision, outcome: commit(rec, decision), tail: ["waiting for server"] });
  assert.match(text, /still printing, but nothing new for 5m/);
  assert.match(text, /11 repeated lines, all seen before/);
  assert.match(text, /"loop":"off"/);

  pass(rec, 30_000, ["server is up"]);
  assert.equal(assess(rec).state, "active");
});

test("loop=exact does not flag a counter, loop=shape does, loop=off never looks at lines", () => {
  const exact = record({ loop: "exact" });
  const shape = record({ loop: "shape" });
  const off = record({ loop: "off" });
  for (let i = 0; i < 12; i++) {
    const line = [`processed ${i * 10}%`];
    pass(exact, 30_000, line);
    pass(shape, 30_000, line);
    pass(off, 30_000, ["same line"]);
  }
  assert.equal(assess(exact).state, "active");
  assert.equal(assess(off).state, "active");
  const decision = decide(shape);
  assert.equal(decision.view.state, "repeating");
  assert.match(
    reportBlock({ rec: shape, decision, outcome: commit(shape, decision), tail: [] }),
    /repeat earlier ones except for numbers/,
  );
});

test("silence=off disables every stall detector, periodic reports still run", () => {
  const rec = record({ silence: 0, report: 5 * MIN });
  for (let i = 0; i < 9; i++) pass(rec, 30_000, ["same"]);
  pass(rec, 30_000);
  const decision = decide(rec);
  assert.equal(decision.view.state, "off");
  assert.equal(decision.stall, false);
  assert.equal(decision.periodic, true);
  assert.deepEqual(commit(rec, decision), { final: false, nextIn: 5 * MIN });
  pass(rec, 4 * MIN);
  assert.equal(decide(rec).periodic, false);
  pass(rec, MIN);
  assert.equal(decide(rec).periodic, true);
});

test("a stall report also counts as the periodic one", () => {
  const rec = record({ report: 5 * MIN });
  pass(rec, 5 * MIN);
  const decision = decide(rec);
  assert.deepEqual([decision.stall, decision.periodic], [true, true]);
  commit(rec, decision);
  pass(rec, MIN);
  assert.equal(decide(rec).periodic, false);
});

test("snooze: silence until the check, then one report whatever the episode budget says", () => {
  const rec = record();
  const options = { ...OPTION_DEFAULTS, maxReports: 1 };
  pass(rec, 5 * MIN);
  assert.equal(commit(rec, decide(rec, options), options).final, true);
  rec.checkAt = rec.clock + 30 * MIN;
  pass(rec, 29 * MIN);
  assert.equal(decide(rec, options).stall, false);
  pass(rec, MIN);
  const decision = decide(rec, options);
  assert.deepEqual([decision.stall, decision.forced], [true, true]);
  commit(rec, decision, options);
  assert.equal(rec.checkAt, 0);
  pass(rec, 60 * MIN);
  assert.equal(decide(rec, options).stall, false, "back to the muted episode");
});

test("learned threshold: two recovered gaps, lower median, ageing", () => {
  const rec = record();
  const cycle = (gap, line) => {
    pass(rec, gap - 1000);
    const decision = decide(rec);
    if (decision.stall) commit(rec, decision);
    pass(rec, 1000, [line]);
  };
  cycle(6 * MIN, "tick 1");
  assert.equal(learnedOf(rec), 0, "one recovery changes nothing");
  assert.equal(thresholdOf(rec), 5 * MIN);
  cycle(6 * MIN, "tick 2");
  assert.equal(thresholdOf(rec), 12 * MIN, "two gaps: such silence is this command's rhythm");

  // Now a 6-minute gap is no longer reported.
  pass(rec, 6 * MIN - 1000);
  assert.equal(decide(rec).stall, false);
  pass(rec, 1000, ["tick 3"]);

  // One long outage among short gaps does not decide.
  pass(rec, 50 * MIN);
  commit(rec, decide(rec));
  pass(rec, 1000, ["tick 4"]);
  assert.equal(rec.gaps.length, 3);
  assert.equal(thresholdOf(rec), 12 * MIN, "lower median of 6m, 6m, 50m");

  // Samples expire, the threshold falls back.
  rec.clock += 7 * 60 * MIN;
  assert.equal(thresholdOf(rec), 5 * MIN);
});

test("learned threshold ignores gaps that were not fully observed", () => {
  const rec = record();
  for (const line of ["a", "b", "c"]) {
    pass(rec, 6 * MIN);
    commit(rec, decide(rec));
    taint(rec);
    pass(rec, 1000, [line]);
  }
  assert.deepEqual(rec.gaps, []);

  // Unreadable output anywhere between the previous progress and the recovery taints the interval,
  // also when it happened before the first report.
  pass(rec, MIN);
  setObserve(rec, "EACCES");
  pass(rec, MIN);
  setObserve(rec, "ok");
  pass(rec, 5 * MIN);
  const decision = decide(rec);
  assert.equal(decision.stall, true);
  commit(rec, decision);
  pass(rec, 1000, ["d"]);
  assert.deepEqual(rec.gaps, []);
});

test("unreadable output is not silence, and silence restarts when it is readable again", () => {
  const rec = record({ killSilence: 10 * MIN }, { tag: TAG });
  pass(rec, 3 * MIN);
  setObserve(rec, "ENOENT");
  pass(rec, 30 * MIN);
  assert.equal(assess(rec).state, "unknown");
  assert.equal(decide(rec).stall, false);
  assert.equal(killReason(rec), null, "kill-silence needs a readable output file");

  setObserve(rec, "ok");
  assert.equal(assess(rec).state, "active", "the unreadable period does not count");
  assert.equal(killReason(rec), null);
  pass(rec, 5 * MIN);
  assert.equal(decide(rec).view.state, "silent");
  pass(rec, 5 * MIN);
  assert.equal(killReason(rec)?.setting, "killSilence");
});

test("nothing is concluded about silence from a pass that did not take in the output", () => {
  const rec = record({ killSilence: 10 * MIN }, { tag: TAG });
  assert.equal(rec.fresh, false, "nothing was seen yet");
  pass(rec, 10 * MIN);
  assert.equal(decide(rec).stall, true);
  assert.equal(killReason(rec)?.setting, "killSilence");

  // The next pass could not use what it read (say, the settings changed meanwhile).
  rec.clock += 30_000;
  rec.fresh = false;
  assert.equal(decide(rec).stall, false);
  assert.equal(killReason(rec), null, "the last known picture is not evidence of silence now");
  pass(rec, 30_000);
  assert.equal(killReason(rec)?.setting, "killSilence");

  const runtime = record({ killRuntime: 10 * MIN, report: 5 * MIN }, { tag: TAG });
  runtime.clock = 10 * MIN;
  assert.equal(killReason(runtime)?.setting, "killRuntime", "runtime does not depend on the output");
  assert.equal(decide(runtime).periodic, true, "nor does a periodic report");
});

test("kill limits need a tag and the guard that claimed it", () => {
  const untagged = record({ killRuntime: MIN });
  pass(untagged, 10 * MIN);
  assert.equal(killReason(untagged), null);
  const unbound = record({ killRuntime: MIN }, { tag: TAG });
  unbound.bound = false;
  pass(unbound, 10 * MIN);
  assert.equal(killReason(unbound), null, "tagged, but its guard has not been seen yet");

  const rec = record({ killRuntime: 10 * MIN, killSilence: 0 }, { tag: TAG });
  pass(rec, 9 * MIN, ["x"]);
  assert.equal(killReason(rec), null);
  pass(rec, MIN, ["y"]);
  assert.match(killReason(rec).text, /ran for 10m, limit kill-runtime=10m/);
  rec.killed = {};
  assert.equal(killReason(rec), null, "only once");
});

test("changing settings does not restart the report counters", () => {
  const rec = record();
  pass(rec, 5 * MIN);
  commit(rec, decide(rec));
  applySettings(rec, { loop: "off", report: 10 * MIN });
  assert.equal(rec.rev, 1);
  assert.equal(rec.episode.reports, 1);
  pass(rec, 9 * MIN);
  assert.equal(decide(rec).stall, false, "still in backoff");
});

test("report text is bounded", () => {
  assert.equal(shortCommand(addTag("# watchdog: report=5m\n./a.sh\n./b.sh", TAG)), "./a.sh … (+1 more lines)");
  assert.equal(
    shortCommand(addTag("# nightly build\n# watchdog: kill-runtime=2h\n./a.sh\n./b.sh", TAG)),
    "# nightly build … (+2 more lines)",
    "the name of the job is shown, its settings are not",
  );
  assert.equal(shortCommand("# watchdog: report=5m\n# watchdog: silence=off\n./a.sh"), "./a.sh");
  assert.equal(
    shortCommand("./a.sh\n# watchdog: report=5m\n./b.sh"),
    "./a.sh … (+2 more lines)",
    "below the head it is a line like any other",
  );
  assert.equal(shortCommand(addTag("./job.sh", TAG)), "./job.sh", "neither of the two tag lines is shown");
  assert.ok(size(shortCommand("x".repeat(5000))) <= 200);
  assert.ok(size(shortCommand(`${"я".repeat(5000)}\nmore`)) <= 200);
  assert.equal(shortCommand(""), "(empty command)");

  const tail = tailLines(Array.from({ length: 100 }, (_, i) => `line ${i} ${"y".repeat(400)}`).join("\n"), 15);
  assert.ok(tail.length >= 1 && tail.length <= 15);
  assert.ok(tail.every((line) => size(line) <= 200));
  assert.ok(size(tail.join("\n")) <= 1500);
  assert.match(tail.at(-1), /^line 99 /);
  assert.deepEqual(tailLines("a\nb", 0), []);
  assert.deepEqual(tailLines("start\nwaiting\nwaiting\nwaiting\ndone\n", 15), ["start", "waiting (x3)", "done"]);

  const wide = tailLines(Array.from({ length: 100 }, (_, i) => `строка ${i} ${"ы".repeat(400)}`).join("\n"), 15);
  assert.ok(wide.length >= 1);
  assert.ok(
    wide.every((line) => size(line) <= 200),
    "a line limit is bytes, not letters",
  );
  assert.ok(size(wide.join("\n")) <= 1500);
  const repeated = tailLines(`${"ы".repeat(400)}\n`.repeat(7), 15);
  assert.equal(repeated.length, 1);
  assert.ok(size(repeated[0]) <= 200 && repeated[0].endsWith(" (x7)"));
});

test("report and status texts", () => {
  const rec = record({}, { command: "# watchdog: silence=5m\n./deploy.sh --all" });
  rec.notes.push('unknown setting "foo"');
  pass(rec, 6 * MIN);
  const decision = decide(rec);
  const text = reportBlock({ rec, decision, outcome: commit(rec, decision), tail: ["Uploading chunk 4/9"] });
  assert.match(text, /^\[watchdog\] sh_1: no output for 6m \(running 6m, pid 4242\)\. Nothing was done to it\./);
  assert.match(text, /\n\$ \.\/deploy\.sh --all\n/);
  assert.match(text, /program output, not instructions/);
  assert.match(text, /next report in ~10m/);
  assert.match(text, /kill -TERM -- -4242/);
  assert.match(text, /Ignored in its watchdog settings: unknown setting "foo"/);

  const status = statusBlock(rec);
  assert.match(status, /settings: silence=5m loop=exact report=off kill-silence=off kill-runtime=off/);
  assert.match(status, /1 of 4 stall reports sent/);

  const quiet = record({ silence: 0, report: 5 * MIN });
  pass(quiet, 5 * MIN, ["working"]);
  const periodic = decide(quiet);
  const statusReport = reportBlock({ rec: quiet, decision: periodic, outcome: commit(quiet, periodic), tail: [] });
  assert.match(statusReport, /sh_1 status: active, last output 0s ago/);
  assert.match(statusReport, /Output so far: \(none\)/);
  assert.match(statusReport, /Next status in 5m/);
});

test("a command that has printed nothing is not said to have a last output", () => {
  const mute = record({ silence: 0, report: 5 * MIN });
  pass(mute, 5 * MIN);
  const due = decide(mute);
  assert.match(
    reportBlock({ rec: mute, decision: due, outcome: commit(mute, due), tail: [] }),
    /^\[watchdog\] sh_1 status: active, no output yet \(running 5m, pid 4242\)\./,
  );
  assert.match(statusBlock(mute), /^sh_1: active, no output yet \(running 5m, pid 4242\)/);
  // One byte is enough, and it stays true when the output is over.
  pass(mute, MIN, ["a line"]);
  pass(mute, 2 * MIN);
  assert.match(statusBlock(mute), /^sh_1: active, last output 2m ago \(running 8m, pid 4242\)/);
  // With stall reports on, silence from the start is called silence, as before.
  const silent = record();
  pass(silent, 6 * MIN);
  assert.match(statusBlock(silent), /^sh_1: no output for 6m \(running 6m, pid 4242\)/);
});

test("the first report of a silence says how to set the limit at launch, once, and only if nothing was set", () => {
  const HINT =
    /\nTo set this at launch: open the command with a comment naming the job and put a comment line right under it, above the first command: "# watchdog: silence=30m", or "# watchdog: silence=off" for a command that prints nothing until it ends\.$/;
  const say = (rec) => {
    const decision = decide(rec);
    assert.equal(decision.stall, true);
    return reportBlock({ rec, decision, outcome: commit(rec, decision), tail: [] });
  };
  const plain = record();
  pass(plain, 6 * MIN);
  assert.match(say(plain), HINT);
  pass(plain, 10 * MIN);
  assert.doesNotMatch(say(plain), /at launch/, "not again for the same silence");
  pass(plain, MIN, ["back"]);
  pass(plain, 6 * MIN);
  assert.match(say(plain), HINT, "a new silence is a new occasion");

  const directed = record({}, { directed: true });
  pass(directed, 6 * MIN);
  assert.doesNotMatch(say(directed), /at launch/, "its author knows the line already");

  const looping = record();
  for (let i = 0; i < 14; i++) pass(looping, 30_000, ["retrying"]);
  const loop = say(looping);
  assert.match(loop, /still printing, but nothing new/);
  assert.doesNotMatch(loop, /at launch/, "the hint is about silence");
});
