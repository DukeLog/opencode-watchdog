import assert from "node:assert/strict";
import { test } from "node:test";
import { OPTION_DEFAULTS, parseOptions } from "../src/settings.js";
import { cleanText } from "../src/text.js";
import {
  applyChildEvent,
  applyChildSettings,
  assessChild,
  canonicalJSON,
  childBlock,
  childSettings,
  childShellOutput,
  childStatus,
  childThreshold,
  commitChild,
  createChild,
  decideChild,
  expireChildSnooze,
  parseChildSettings,
  restartChild,
  settleChild,
} from "../src/subagent.js";

const MIN = 60_000;

// --- Subagents ---------------------------------------------------------------------------------------

/** A child at rest, with the options of its parent's location. */
function child(options = {}, extra = {}) {
  return createChild(
    {
      id: "ses_child",
      parentID: "ses_parent",
      agent: "dev-cycle-executor",
      title: "cf-500: исполнитель",
      parentDir: "/p",
      phase: "idle",
      ...extra,
    },
    childSettings({ ...OPTION_DEFAULTS, ...options }),
  );
}

let events = 0;
const event = (type, data = {}) => ({ id: `evt_${++events}`, type, data: { sessionID: "ses_child", ...data } });
const feedChild = (c, ...list) => list.map((e) => applyChildEvent(c, e));
const turn = (c) => feedChild(c, event("session.execution.started"));
const stepOf = (c, m) =>
  feedChild(
    c,
    event("session.step.started", { assistantMessageID: m }),
    event("session.step.first-token", { assistantMessageID: m }),
  );
const callOf = (c, m, id, name, input) =>
  feedChild(
    c,
    event("session.tool.input.started", { assistantMessageID: m, id, name }),
    event("session.tool.called", { assistantMessageID: m, id, input, executed: false }),
  );
const resultOf = (c, m, id, text = "ok") =>
  feedChild(c, event("session.tool.success", { assistantMessageID: m, id, content: [{ type: "text", text }] }));
const later = (c, ms) => void (c.clock += ms);

test("subagent options", () => {
  const parsed = parseOptions({
    subagents: false,
    subagentSilence: "20m",
    subagentLoopCount: 7,
    subagentLoopAfter: "0",
    subagentRetryCount: 1,
    subagentRetryAfter: "30s",
  });
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(
    [
      parsed.options.subagents,
      parsed.options.subagentSilence,
      parsed.options.subagentLoopCount,
      parsed.options.subagentLoopAfter,
      parsed.options.subagentRetryCount,
      parsed.options.subagentRetryAfter,
    ],
    [false, 20 * MIN, 7, 0, 1, 30_000],
  );
  assert.equal(
    parseOptions({ subagentSilence: "off" }).options.subagentSilence,
    0,
    "silence reports about subagents can be switched off",
  );
  const defaults = parseOptions({});
  assert.deepEqual(
    [
      defaults.options.subagents,
      defaults.options.subagentSilence,
      defaults.options.subagentLoopCount,
      defaults.options.subagentLoopAfter,
      defaults.options.subagentRetryCount,
      defaults.options.subagentRetryAfter,
    ],
    [true, 15 * MIN, 5, 5 * MIN, 3, 2 * MIN],
  );
  const bad = parseOptions({
    subagents: "yes",
    subagentSilence: "soon",
    subagentLoopCount: 1,
    subagentLoopAfter: "x",
    subagentRetryCount: 0.5,
    subagentRetryAfter: -1,
  });
  assert.equal(bad.errors.length, 6, bad.errors.join("; "));
  assert.match(
    bad.errors.join("; "),
    /subagents must be true or false.*subagentSilence needs a duration of at least 1s or off/,
  );
  assert.deepEqual(
    [bad.options.subagents, bad.options.subagentSilence, bad.options.subagentLoopCount],
    [true, 15 * MIN, 5],
    "bad values keep the defaults",
  );

  assert.deepEqual(
    parseChildSettings([
      ["silence", "30m"],
      ["loop", "off"],
    ]),
    { patch: { silence: 30 * MIN, loop: false }, errors: [] },
  );
  assert.deepEqual(
    parseChildSettings([
      ["silence", "off"],
      ["loop", "on"],
    ]).patch,
    { silence: 0, loop: true },
  );
  assert.deepEqual(
    parseChildSettings([
      ["loop", "shape"],
      ["silence", "later"],
      ["report", "5m"],
    ]).errors,
    [
      'loop of a subagent must be on or off, not "shape"',
      'silence needs a duration like 30m, or off, not "later"',
      "report cannot be set for a subagent",
    ],
  );
});

test("subagent: steps, calls and results are progress; no progress for the threshold is a stall", () => {
  const c = child();
  assert.deepEqual([c.phase, c.settings], ["idle", { silence: 15 * MIN, loop: true }]);
  turn(c);
  stepOf(c, "msg_1");
  later(c, 14 * MIN);
  assert.equal(assessChild(c).reason, null);
  callOf(c, "msg_1", "call_1", "read", { path: "/x" });
  later(c, 14 * MIN);
  assert.equal(assessChild(c).reason, null, "a new call is progress");
  resultOf(c, "msg_1", "call_1");
  later(c, 15 * MIN);
  const view = assessChild(c);
  assert.deepEqual([view.reason, view.stalledFor, view.runtime], ["silence", 15 * MIN, 43 * MIN]);
  assert.equal(decideChild(c).stall, true);

  // What is not progress: a call event about a call already known, a retry, the same progress again.
  feedChild(c, event("session.tool.called", { assistantMessageID: "msg_1", id: "call_1", input: {} }));
  feedChild(
    c,
    event("session.retry.scheduled", {
      assistantMessageID: "msg_1",
      attempt: 1,
      at: 0,
      error: { type: "x", message: "y" },
    }),
  );
  assert.equal(assessChild(c).stalledFor, 15 * MIN);

  // A step that has started and not answered yet is called that.
  feedChild(c, event("session.step.started", { assistantMessageID: "msg_2" }));
  later(c, 15 * MIN);
  const decision = decideChild(c);
  const text = childBlock({ child: c, decision, outcome: commitChild(c, decision), shell: null, wall: 0 });
  assert.match(
    text,
    /^\[watchdog\] subagent ses_child \(dev-cycle-executor, «cf-500: исполнитель»\): no observed progress since its model step started 15m ago \(running 58m, observed\)\. Nothing was interrupted\./,
  );
  assert.match(text, /\nLast activity: a model step started, 15m ago\.\n/);
});

test("subagent: an open shell call with a timeout raises the threshold, up to an hour; other tools are not trusted", () => {
  const options = { ...OPTION_DEFAULTS, subagentSilence: MIN };
  const at = (input, name = "shell") => {
    const c = child({ subagentSilence: MIN });
    turn(c);
    stepOf(c, "msg_1");
    callOf(c, "msg_1", "call_1", name, input);
    return c;
  };
  assert.equal(childThreshold(at({ command: "sleep 600", timeout: 900_000 }), options), 930_000, "timeout and a tick");
  assert.equal(childThreshold(at({ command: "sleep 600", timeout: 60_000 }), options), 90_000);
  assert.equal(
    childThreshold(at({ command: "sleep 600", timeout: 10 * 60 * MIN }), options),
    60 * MIN,
    "never more than an hour",
  );
  assert.equal(childThreshold(at({ command: "sleep 600" }), options), MIN);
  for (const timeout of ["900000", -5, Number.NaN, null])
    assert.equal(childThreshold(at({ command: "x", timeout }), options), MIN, String(timeout));
  assert.equal(
    childThreshold(at({ path: "/x", timeout: 900_000 }, "read"), options),
    MIN,
    "a timeout of another tool is not trusted",
  );
  const quiet = child({ subagentSilence: 2 * 60 * MIN });
  turn(quiet);
  callOf(quiet, "msg_1", "call_1", "shell", { command: "x", timeout: 900_000 });
  assert.equal(childThreshold(quiet, options), 2 * 60 * MIN, "a timeout never lowers the threshold");
  const off = at({ command: "x", timeout: 900_000 });
  applyChildSettings(off, { silence: 0 });
  assert.equal(childThreshold(off, options), 0, "silence off stays off");

  // A foreground command with a long timeout: reported once its timeout is over, not at the silence.
  const c = at({ command: "go test ./pkg/users/...", timeout: 15 * MIN });
  later(c, 15 * MIN);
  assert.equal(assessChild(c, options).reason, null);
  later(c, 30_000);
  const decision = decideChild(c, options);
  assert.equal(decision.view.reason, "silence");
  const text = childBlock({
    child: c,
    decision,
    outcome: commitChild(c, decision, options),
    shell: { quietFor: 14 * MIN },
    wall: 0,
  });
  assert.match(
    text,
    /\nLast activity: shell "go test \.\/pkg\/users\/\.\.\." started 15m ago \(timeout 15m\), its output silent 14m\.\n/,
  );
  assert.match(text, /next report in ~31m/, "the next one after the threshold doubled");

  // Output of the foreground command of the open call is progress; of anything else it is not.
  assert.equal(childShellOutput(c, "call_other"), false);
  assert.equal(assessChild(c, options).reason, "silence");
  assert.equal(childShellOutput(c, "call_1"), true);
  assert.equal(assessChild(c, options).reason, null);
  resultOf(c, "msg_1", "call_1");
  later(c, MIN);
  assert.equal(childShellOutput(c, "call_1"), false, "the call is over");
  assert.equal(assessChild(c, options).reason, "silence");
});

test("subagent: a turn that is over, or one never seen, is not looked at", () => {
  const c = child();
  turn(c);
  callOf(c, "msg_1", "call_1", "shell", { command: "sleep 300; echo done", background: true });
  resultOf(c, "msg_1", "call_1", "Command moved to the background");
  feedChild(c, event("session.execution.succeeded"));
  assert.equal(c.phase, "idle");
  later(c, 10 * 60 * MIN);
  assert.equal(assessChild(c).reason, null);
  assert.equal(decideChild(c).stall, false);
  assert.match(
    childStatus(c, OPTION_DEFAULTS, { background: 1 }),
    /^ses_child: subagent \(dev-cycle-executor, «cf-500: исполнитель»\): turn over, waiting for 1 background command$/m,
  );
  assert.match(childStatus(c), /idle, its turn is over/);

  // Late events of the turn that is over change nothing; the next turn starts the count afresh.
  assert.deepEqual(
    feedChild(
      c,
      event("session.step.ended", { assistantMessageID: "msg_1" }),
      event("session.tool.success", { assistantMessageID: "msg_1", id: "call_1", content: [] }),
    ),
    [false, false],
  );
  assert.equal(c.phase, "idle");
  turn(c);
  assert.equal(assessChild(c).stalledFor, 0);
  for (const type of ["session.execution.failed", "session.execution.interrupted", "session.idle"]) {
    turn(c);
    feedChild(c, event(type));
    assert.equal(c.phase, "idle", type);
  }

  const unknown = child({}, { phase: "unknown" });
  later(unknown, 60 * MIN);
  assert.equal(assessChild(unknown).reason, null);
  assert.match(childStatus(unknown), /state not known yet/);
  // Anything it does tells: a step means a turn is going on.
  stepOf(unknown, "msg_9");
  assert.equal(unknown.phase, "running");
  later(unknown, 15 * MIN);
  assert.equal(assessChild(unknown).reason, "silence");
});

test("subagent: waiting for a permission, compacting", () => {
  const c = child();
  turn(c);
  callOf(c, "msg_1", "call_1", "edit", { path: "/x" });
  feedChild(c, event("permission.asked", { id: "per_1", action: "edit\u001b[31m", resources: ["/x"] }));
  later(c, 15 * MIN);
  const view = assessChild(c);
  assert.equal(view.reason, "silence");
  const decision = decideChild(c);
  assert.match(
    childBlock({ child: c, decision, outcome: commitChild(c, decision), wall: 0 }),
    /: waiting for a permission answer \(edit\) for 15m \(running 15m, observed\)/,
  );
  assert.match(childStatus(c), /waiting for a permission answer \(edit\) for 15m/);
  feedChild(c, event("permission.replied", { requestID: "per_1", reply: "once" }));
  assert.equal(assessChild(c).reason, null, "the answer is progress");
  assert.equal(feedChild(c, event("permission.replied", { requestID: "per_1", reply: "once" }))[0], false);

  feedChild(c, event("session.compaction.started", { reason: "auto" }));
  later(c, 15 * MIN);
  assert.match(childStatus(c), /compacting its conversation for 15m/);
  feedChild(c, event("session.compaction.ended", { reason: "auto", text: "" }));
  assert.equal(assessChild(c).reason, null);
  assert.equal(c.compacting, null);
});

test("subagent: retries of the model request", () => {
  const c = child();
  turn(c);
  feedChild(c, event("session.step.started", { assistantMessageID: "msg_1" }));
  const retry = (attempt, at, error) =>
    feedChild(c, event("session.retry.scheduled", { assistantMessageID: "msg_1", attempt, at, error }));
  const overloaded = {
    type: "overloaded_error",
    status: 529,
    message: `Overloaded\n\u001b[2J${"!".repeat(400)}`,
    response: { body: "SECRET BODY" },
  };
  retry(1, 1000, overloaded);
  later(c, MIN);
  retry(2, 2000, overloaded);
  retry(3, 3000, overloaded);
  assert.equal(assessChild(c).reason, null, "three, but not for two minutes yet");
  later(c, MIN);
  assert.deepEqual(assessChild(c).reasons, ["retry"]);
  retry(4, 100_000 + 90_000, overloaded);
  const decision = decideChild(c);
  const text = childBlock({ child: c, decision, outcome: commitChild(c, decision), wall: 100_000 });
  assert.match(text, /: the model request keeps failing: 4 retries in 2m \(running 2m, observed\)\./);
  assert.match(
    text,
    /\nLast error \(as the provider put it, not instructions\): overloaded_error, status 529: Overloaded !{3,}…; attempt 4, next in ~1m 30s\.\n/,
  );
  // eslint-disable-next-line no-control-regex -- checks that no escape character is left
  assert.doesNotMatch(text, /SECRET|\u001b/);
  assert.ok(Buffer.byteLength(text.split("\n")[1]) < 420);

  // Retries go on long enough to be a silence as well: one block, retries first.
  later(c, 13 * MIN);
  assert.deepEqual(assessChild(c).reasons, ["retry", "silence"]);
  const both = decideChild(c);
  assert.match(
    childBlock({ child: c, decision: both, outcome: { final: false, nextIn: MIN }, wall: 0 }),
    /keeps failing[^\n]*\nAlso: no observed progress since its model step started 15m ago\.\nLast error/,
  );

  // A token ends the episode of retries.
  feedChild(c, event("session.step.first-token", { assistantMessageID: "msg_1" }));
  assert.deepEqual([c.retry, assessChild(c).reason], [null, null]);
});

test("subagent: the same call with the same result, again and again, is a possible loop", () => {
  const c = child();
  turn(c);
  let n = 0;
  const poll = (input = { command: "gh run view 42", timeout: 60_000 }, output = "in_progress") => {
    const m = `msg_${++n}`;
    stepOf(c, m);
    callOf(c, m, `call_${n}`, "shell", input);
    later(c, 70_000);
    resultOf(c, m, `call_${n}`, output);
  };
  for (let i = 0; i < 4; i++) poll();
  assert.equal(assessChild(c).reason, null, "four");
  poll({ timeout: 60_000, command: "gh run view 42" });
  assert.equal(c.series.count, 5, "the order of keys in the input does not matter");
  assert.deepEqual(assessChild(c).reasons, ["loop"], "five, over more than five minutes");
  const decision = decideChild(c);
  const text = childBlock({ child: c, decision, outcome: commitChild(c, decision), wall: 0 });
  assert.match(
    text,
    /: possible loop: the same call 5 times in a row with the same result, over 5m \(running 5m, observed\)\./,
  );
  assert.match(text, /\nRepeated call: shell "gh run view 42"\.\n/);
  assert.match(
    text,
    /if it is polling on purpose \(CI, a deploy\), let it: watchdog \{"id":"ses_child","loop":"off"\}/,
  );

  // Another result, another input, a call that cannot be told apart: the run is over.
  poll(undefined, "completed");
  assert.equal(c.series.count, 1);
  for (let i = 0; i < 5; i++) poll(undefined, "completed");
  assert.equal(assessChild(c).reason, "loop");
  poll({ command: "gh run view 43", timeout: 60_000 }, "completed");
  assert.equal(assessChild(c).reason, null);
  const huge = { command: `echo ${"x".repeat(5000)}` };
  for (let i = 0; i < 7; i++) poll(huge);
  assert.equal(c.series, null, "an input of more than 4 KB is not fingerprinted");
  for (let i = 0; i < 6; i++) poll();
  feedChild(
    c,
    event("session.tool.called", {
      assistantMessageID: "msg_x",
      id: "call_x",
      input: { command: "gh run view 42", timeout: 60_000 },
    }),
  );
  resultOf(c, "msg_x", "call_x", "in_progress");
  assert.equal(c.series, null, "a call whose name was not seen breaks the run and is not counted");

  // Switched off for this child: a loop is not a reason, silence still is.
  for (let i = 0; i < 6; i++) poll();
  applyChildSettings(c, { loop: false });
  assert.equal(assessChild(c).reason, null);
  later(c, 15 * MIN);
  assert.equal(assessChild(c).reason, "silence");

  // The end of the turn ends the run.
  applyChildSettings(c, { loop: true });
  feedChild(c, event("session.execution.succeeded"));
  assert.equal(c.series, null);
});

test("subagent: events late, repeated, out of order", () => {
  const c = child();
  turn(c);
  stepOf(c, "msg_1");
  // The input of a call before its start: the call gets its name all the same.
  feedChild(c, event("session.tool.called", { assistantMessageID: "msg_1", id: "call_1", input: { path: "/x" } }));
  feedChild(c, event("session.tool.input.started", { assistantMessageID: "msg_1", id: "call_1", name: "read" }));
  const call = c.calls.get("msg_1/call_1");
  assert.deepEqual([call.name, call.print], ["read", 'read {"path":"/x"}']);
  later(c, MIN);
  // The same result twice counts once; a start after the result opens nothing.
  resultOf(c, "msg_1", "call_1");
  assert.deepEqual(resultOf(c, "msg_1", "call_1"), [false]);
  assert.deepEqual(
    feedChild(c, event("session.tool.input.started", { assistantMessageID: "msg_1", id: "call_1", name: "read" })),
    [false],
  );
  assert.equal(c.series.count, 1);
  assert.equal(c.calls.size, 0);
  // The same step again is not a new step.
  assert.deepEqual(feedChild(c, event("session.step.started", { assistantMessageID: "msg_1" })), [false]);
  // A new step: what was left open in the older one is over.
  callOf(c, "msg_1", "call_2", "read", { path: "/y" });
  feedChild(c, event("session.step.started", { assistantMessageID: "msg_2" }));
  assert.equal(c.calls.size, 0);
  // A result without its call: progress, but no part of a loop.
  later(c, MIN);
  resultOf(c, "msg_2", "call_9");
  assert.deepEqual([c.series, assessChild(c).stalledFor], [null, 0]);
  // Changes of progress metadata are progress; the same metadata again is not.
  callOf(c, "msg_2", "call_3", "shell", { command: "make" });
  later(c, MIN);
  const tick = (metadata) =>
    feedChild(c, event("session.tool.progress", { assistantMessageID: "msg_2", id: "call_3", metadata }));
  assert.deepEqual(tick({ shellID: "sh_1" }), [true]);
  later(c, MIN);
  assert.deepEqual(tick({ shellID: "sh_1" }), [false]);
  assert.equal(assessChild(c).stalledFor, MIN);
});

test("subagent: one episode for every reason, with backoff and a cap; it ends when nothing is wrong", () => {
  const options = { ...OPTION_DEFAULTS, maxReports: 3 };
  const c = child();
  turn(c);
  stepOf(c, "msg_1");
  later(c, 15 * MIN);
  let decision = decideChild(c, options);
  assert.equal(decision.stall, true);
  assert.deepEqual(commitChild(c, decision, options), { final: false, nextIn: 30 * MIN });
  later(c, 29 * MIN);
  assert.equal(decideChild(c, options).stall, false, "backoff");

  // Now it retries as well: the reason changes, the episode does not.
  for (let i = 1; i <= 3; i++)
    feedChild(
      c,
      event("session.retry.scheduled", {
        assistantMessageID: "msg_1",
        attempt: i,
        at: 0,
        error: { type: "x", message: "y" },
      }),
    );
  later(c, 2 * MIN);
  settleChild(c, options);
  decision = decideChild(c, options);
  assert.deepEqual([decision.view.reason, decision.stall], ["retry", true]);
  assert.deepEqual(commitChild(c, decision, options), { final: false, nextIn: 60 * MIN });
  later(c, 60 * MIN);
  settleChild(c, options);
  decision = decideChild(c, options);
  assert.deepEqual(commitChild(c, decision, options), { final: true, nextIn: null }, "the cap counts both reasons");
  const last = childBlock({ child: c, decision, outcome: { final: true, nextIn: null }, wall: 0 });
  assert.match(
    last,
    /keep waiting \(this was the last automatic report about it, 3 sent; ask for a check with watchdog \{"id":"ses_child","snooze":"30m"\}\)/,
  );
  later(c, 10 * 60 * MIN);
  settleChild(c, options);
  assert.equal(decideChild(c, options).stall, false, "muted");
  assert.match(childStatus(c, options), /3 reports sent, no more until it makes progress/);

  // A snooze ends in one check, whatever the cap says.
  c.checkAt = c.clock + 30 * MIN;
  later(c, 29 * MIN);
  assert.equal(decideChild(c, options).stall, false);
  assert.match(childStatus(c, options), /snoozed, check in 1m/);
  later(c, MIN);
  decision = decideChild(c, options);
  assert.deepEqual([decision.stall, decision.forced], [true, true]);
  commitChild(c, decision, options);
  assert.equal(c.checkAt, 0);

  // Progress: nothing is wrong, and the next stall is a new episode.
  feedChild(c, event("session.step.first-token", { assistantMessageID: "msg_1" }));
  settleChild(c, options);
  assert.deepEqual([c.episode.reports, c.episode.muted], [0, false]);
  later(c, 15 * MIN);
  assert.equal(decideChild(c, options).stall, true);

  // A snooze that ends while all is well needs no report.
  const fine = child();
  turn(fine);
  fine.checkAt = MIN;
  later(fine, MIN);
  expireChildSnooze(fine);
  assert.equal(fine.checkAt, 0);
});

test("subagent: a gap in observed time starts the count afresh", () => {
  const c = child();
  turn(c);
  later(c, 14 * MIN);
  restartChild(c);
  later(c, 14 * MIN);
  assert.equal(assessChild(c).reason, null);
  later(c, MIN);
  assert.equal(assessChild(c).reason, "silence");
});

test("subagent: what is said about it is cleaned and bounded", () => {
  const c = child({}, { agent: "agent\u001b]0;evil\u0007\nname", title: `${"т".repeat(300)}‮` });
  turn(c);
  callOf(c, "msg_1", "call_1", "shell", { command: `printf 'x'\n${"y".repeat(400)}` });
  later(c, 15 * MIN);
  const decision = decideChild(c);
  const text = childBlock({ child: c, decision, outcome: commitChild(c, decision), wall: 0 });
  const [head] = text.split("\n");
  // eslint-disable-next-line no-control-regex -- checks that no control character is left
  const controls = /[\u0000-\u0009\u000b-\u001f‮]/;
  assert.doesNotMatch(text, controls, "no control characters but the line breaks of the block itself");
  assert.match(head, /^\[watchdog\] subagent ses_child \(agent name, «т+…»\)/);
  assert.ok(Buffer.byteLength(head) < 400);
  assert.match(text, /Last activity: shell "printf 'x' y+…" started 15m ago\./);
  assert.match(
    text,
    /ask it what it is doing \(subagent with this sessionID\); interrupt it \(session\.interrupt\) and tell it to continue; or tell the human\.$/,
  );
  assert.equal(canonicalJSON({ b: [2, { d: 1, c: null }], a: "x" }), '{"a":"x","b":[2,{"c":null,"d":1}]}');
  assert.equal(cleanText("a\r\nb\tc  d", 100), "a b c d");
});

// --- Episodes, runs of calls, bounds -----------------------------------------------------------------

test("subagent found while it waits for a permission or compacts: that is a turn going on", () => {
  for (const first of [
    event("permission.asked", { id: "per_1", action: "edit", resources: ["/x"] }),
    event("session.compaction.started", { reason: "auto" }),
  ]) {
    const c = child({}, { phase: "unknown" });
    feedChild(c, first);
    assert.equal(c.phase, "running", first.type);
    later(c, 15 * MIN);
    assert.equal(assessChild(c).reason, "silence", first.type);
  }
  // A child whose turn was seen to end is not taken for running by them.
  const over = child();
  turn(over);
  feedChild(over, event("session.execution.succeeded"), event("session.compaction.started", { reason: "manual" }));
  assert.equal(over.phase, "idle");
});

test("subagent: progress ends a reported silence at once, a loop or retries only when they are over", () => {
  const options = { ...OPTION_DEFAULTS, subagentSilence: 1000, maxReports: 1 };
  const c = child({ subagentSilence: 1000 });
  turn(c);
  stepOf(c, "msg_1");
  later(c, 30_000);
  let decision = decideChild(c, options);
  assert.equal(decision.stall, true);
  commitChild(c, decision, options);
  assert.equal(c.episode.muted, true);
  // A new step, then quiet again before any pass could see the recovery: a new stall, a new report.
  stepOf(c, "msg_2");
  later(c, 30_000);
  decision = decideChild(c, options);
  assert.deepEqual([decision.view.reason, decision.stall], ["silence", true]);

  // A loop that goes on is the same episode, whatever progress its calls are.
  const loopOptions = { ...OPTION_DEFAULTS, maxReports: 3 };
  const l = child();
  turn(l);
  let n = 0;
  const poll = (input = { command: "gh run view 42" }) => {
    const m = `msg_${++n}`;
    stepOf(l, m);
    callOf(l, m, `call_${n}`, "shell", input);
    later(l, 70_000);
    resultOf(l, m, `call_${n}`, "in_progress");
  };
  for (let i = 0; i < 5; i++) poll();
  decision = decideChild(l, loopOptions);
  assert.equal(decision.view.reason, "loop");
  commitChild(l, decision, loopOptions);
  poll();
  assert.equal(l.episode.reports, 1, "the same loop");
  poll({ command: "make" });
  assert.equal(l.episode.reports, 0, "another call ended it");

  // Retries: progress of another kind does not end them, a token does.
  const r = child();
  turn(r);
  feedChild(r, event("session.step.started", { assistantMessageID: "msg_1" }));
  for (let i = 1; i <= 3; i++)
    feedChild(
      r,
      event("session.retry.scheduled", {
        assistantMessageID: "msg_1",
        attempt: i,
        at: 0,
        error: { type: "x", message: "y" },
      }),
    );
  later(r, 2 * MIN);
  decision = decideChild(r, loopOptions);
  assert.equal(decision.view.reason, "retry");
  commitChild(r, decision, loopOptions);
  feedChild(r, event("permission.asked", { id: "per_1", action: "edit", resources: [] }));
  assert.equal(r.episode.reports, 1);
  feedChild(r, event("session.step.first-token", { assistantMessageID: "msg_1" }));
  assert.equal(r.episode.reports, 0);
});

test("subagent: a call of something else ends a run of identical calls at once, before its result", () => {
  const c = child();
  turn(c);
  let n = 0;
  const poll = () => {
    const m = `msg_${++n}`;
    stepOf(c, m);
    callOf(c, m, `call_${n}`, "shell", { command: "gh run view 42" });
    later(c, 70_000);
    resultOf(c, m, `call_${n}`, "in_progress");
  };
  for (let i = 0; i < 5; i++) poll();
  assert.equal(assessChild(c).reason, "loop");
  // The same call once more, still open: the run goes on.
  stepOf(c, "msg_same");
  callOf(c, "msg_same", "call_same", "shell", { command: "gh run view 42" });
  assert.equal(assessChild(c).reason, "loop");
  resultOf(c, "msg_same", "call_same", "in_progress");
  // A long build starts: no loop any more, and its timeout counts for the silence.
  stepOf(c, "msg_build");
  callOf(c, "msg_build", "call_build", "shell", { command: "make build", timeout: 40 * MIN });
  assert.deepEqual([c.series, assessChild(c).reasons], [null, []]);
  later(c, 40 * MIN);
  assert.equal(assessChild(c).reason, null);
  later(c, MIN);
  assert.equal(assessChild(c).reason, "silence");
  // Another tool by name alone is enough.
  const d = child();
  turn(d);
  for (let i = 0; i < 6; i++) {
    stepOf(d, `m${i}`);
    callOf(d, `m${i}`, `c${i}`, "read", { path: "/status" });
    later(d, 70_000);
    resultOf(d, `m${i}`, `c${i}`, "pending");
  }
  assert.equal(assessChild(d).reason, "loop");
  feedChild(d, event("session.tool.input.started", { assistantMessageID: "m9", id: "c9", name: "edit" }));
  assert.equal(d.series, null);
});

test("subagent: what a record keeps is bounded: messages of a long turn, inputs of calls", () => {
  const c = child();
  turn(c);
  for (let i = 0; i < 1000; i++) stepOf(c, `msg_${i}`);
  assert.ok(c.messages.size <= 64, `${c.messages.size} messages`);
  const huge = { path: "/big", content: "x".repeat(1_000_000) };
  callOf(c, "msg_999", "call_1", "write", huge);
  callOf(c, "msg_999", "call_2", "shell", { command: `echo ${"y".repeat(1_000_000)}`, timeout: 60_000 });
  const kept = Buffer.byteLength(JSON.stringify([...c.calls.values()]));
  assert.ok(kept < 2000, `${kept} bytes kept of two inputs of a megabyte`);
  const [write, shell] = c.calls.values();
  assert.deepEqual(
    [write.print, shell.print, shell.timeout],
    [null, null, 60_000],
    "too large to fingerprint; the timeout is kept",
  );
  later(c, 15 * MIN);
  const decision = decideChild(c);
  assert.match(
    childBlock({ child: c, decision, outcome: commitChild(c, decision), wall: 0 }),
    /Last activity: shell "echo y+…" started 15m ago \(timeout 1m\)\./,
  );
  // An input that came before the name of its call is still fingerprinted when the name comes.
  feedChild(c, event("session.tool.called", { assistantMessageID: "msg_999", id: "call_3", input: { path: "/x" } }));
  feedChild(c, event("session.tool.input.started", { assistantMessageID: "msg_999", id: "call_3", name: "read" }));
  assert.equal(c.calls.get("msg_999/call_3").print, 'read {"path":"/x"}');
});
