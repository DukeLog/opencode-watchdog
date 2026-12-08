import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OPTION_DEFAULTS,
  SETTING_DEFAULTS,
  formatDuration,
  parseDirective,
  parseDuration,
  parseOptions,
  resolveSettings,
  settingKey,
} from "../src/settings.js";
import { MESSAGE_CAP, cleanText, cutBytes, layoutMessage, splitLines } from "../src/text.js";
import {
  CLAIM_ENV,
  LEGACY_CLAIM_ENV,
  addTag,
  guardLine,
  guardScript,
  splitTag,
  stripTags,
  wantsTag,
} from "../src/guard.js";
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

test("durations", () => {
  assert.equal(parseDuration("90s"), 90_000);
  assert.equal(parseDuration("5m"), 5 * MIN);
  assert.equal(parseDuration("1h30m"), 90 * MIN);
  assert.equal(parseDuration("2 hours"), 120 * MIN);
  assert.equal(parseDuration("15 min"), 15 * MIN);
  assert.equal(parseDuration("500ms"), 1000, "clamped to one second");
  assert.equal(parseDuration("45"), 45_000, "a bare number is seconds");
  assert.equal(parseDuration(30), 30_000);
  for (const off of ["off", "OFF", "none", "0", false, 0, null]) assert.equal(parseDuration(off), 0);
  for (const bad of ["", "soon", "5x", "m5", "5m junk", {}, undefined, -1, Number.NaN]) {
    assert.equal(parseDuration(bad), undefined, `rejects ${JSON.stringify(bad)}`);
  }
});

test("duration formatting", () => {
  assert.equal(formatDuration(45_000), "45s");
  assert.equal(formatDuration(150_000), "2m 30s");
  assert.equal(formatDuration(6 * MIN + 20_000), "6m");
  assert.equal(formatDuration(65 * MIN), "1h 5m");
  assert.equal(formatDuration(120 * MIN), "2h");
});

test("directive is read from the comment lines the command opens with, and nowhere else", () => {
  const directive = parseDirective("# watchdog: report=5m silence=off\n./train.sh", "/bin/zsh");
  assert.equal(directive.found, true);
  assert.deepEqual(directive.pairs, [
    ["report", "5m"],
    ["silence", "off"],
  ]);

  // The first line is free for a name of the job: that line is what lists of commands show.
  const named = parseDirective("# train the ranking model\n# watchdog: report=5m silence=off\n./train.sh", "/bin/zsh");
  assert.equal(named.found, true);
  assert.deepEqual(named.pairs, [
    ["report", "5m"],
    ["silence", "off"],
  ]);
  assert.deepEqual(parseDirective("#!/bin/sh\n# nightly\n  # watchdog: silence=30m\n# more\n./x", "/bin/sh").pairs, [
    ["silence", "30m"],
  ]);
  assert.deepEqual(parseDirective("# nightly\r\n# watchdog: silence=30m\r\n./x", "/bin/sh").pairs, [
    ["silence", "30m"],
  ]);
  assert.equal(parseDirective("# watchdog: off", "/bin/sh").off, true, "a command that is nothing but the line");
  assert.equal(parseDirective("# nightly\n# watchdog: off\n./x", "/bin/sh").off, true);

  // Two such lines are one set of settings; the same key twice is an error, as it is on one line.
  const two = parseDirective("# watchdog: report=5m\n# nightly\n# watchdog: silence=off\n./x", "/bin/sh");
  assert.deepEqual(two.pairs, [
    ["report", "5m"],
    ["silence", "off"],
  ]);
  const twice = resolveSettings(
    SETTING_DEFAULTS,
    parseDirective("# watchdog: kill-runtime=1h\n# watchdog: kill-runtime=2h\n./x", "/bin/sh"),
  );
  assert.equal(twice.settings.killRuntime, 0);
  assert.deepEqual(twice.notes, [
    "kill-runtime is given more than once",
    "automatic kill is off for this command, because its settings were not understood completely",
  ]);

  // Nothing below the head is read: not after a command, an empty line, or inside quotes and heredocs.
  assert.equal(parseDirective("./train.sh # watchdog: kill-runtime=1s", "/bin/zsh").found, false);
  assert.equal(parseDirective("echo '# watchdog: kill-runtime=1s'", "/bin/bash").found, false);
  assert.equal(parseDirective("cat <<EOF\n# watchdog: kill-runtime=1s\nEOF", "/bin/sh").found, false);
  assert.equal(parseDirective("# to a file\ncat > f <<EOF\n# watchdog: kill-runtime=1s\nEOF", "/bin/sh").found, false);
  assert.equal(parseDirective("echo '\n# watchdog: kill-runtime=1s\n'", "/bin/sh").found, false);
  assert.equal(parseDirective("\n# watchdog: report=5m\n./x", "/bin/sh").found, false, "an empty line ends the head");
  assert.equal(parseDirective("# nightly\n\n# watchdog: report=5m\n./x", "/bin/sh").found, false);
  assert.equal(parseDirective("cd /srv\n# watchdog: report=5m\n./x", "/bin/sh").found, false);
  // A comment that ends in a backslash ends the head too, itself included.
  assert.equal(parseDirective("# odd \\\n# watchdog: report=5m\n./x", "/bin/sh").found, false);
  assert.equal(parseDirective("# watchdog: report=5m \\\n./x", "/bin/sh").found, false);
});

test("directive is applied only for shells where # starts a comment", () => {
  const command = "# watchdog: report=5m\n./x";
  for (const shell of [
    "/bin/sh",
    "/bin/bash",
    "/opt/homebrew/bin/fish",
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
  ]) {
    assert.equal(parseDirective(command, shell).found, true, shell);
  }
  for (const shell of ["C:\\Windows\\System32\\cmd.exe", "/usr/bin/python3", "", undefined]) {
    assert.equal(parseDirective(command, shell).found, false, String(shell));
  }
});

test("directive: off, separators and unreadable tokens", () => {
  assert.equal(parseDirective("# watchdog: off\nnpm run dev", "zsh").off, true);
  const directive = parseDirective("#watchdog: report=5m, Kill-Silence=30m nonsense loop= =5m", "bash");
  assert.deepEqual(
    directive.pairs,
    [
      ["report", "5m"],
      ["Kill-Silence", "30m"],
      ["loop", ""],
    ],
    "a setting without a value is kept to be rejected by name",
  );
  assert.deepEqual(
    directive.errors.map((error) => error.text),
    ['could not read "nonsense" (expected name=value)', 'could not read "=5m" (expected name=value)'],
  );
});

test("automatic kill needs settings that were understood completely", () => {
  const defaults = { ...SETTING_DEFAULTS, killRuntime: 2 * 60 * MIN, killSilence: 30 * MIN };
  const limits = (line) => {
    const { settings } = resolveSettings(defaults, parseDirective(`# watchdog: ${line}\n./job.sh`, "sh"));
    return [settings.killRuntime, settings.killSilence];
  };
  assert.deepEqual(limits("report=5m"), [2 * 60 * MIN, 30 * MIN], "a clean directive leaves the defaults armed");
  assert.deepEqual(limits("kill-runtime=off"), [0, 30 * MIN], "the plain way to switch one off");
  assert.deepEqual(limits("kill-runtime=1h kill-silence=5m"), [60 * MIN, 5 * MIN]);
  const good = resolveSettings(
    defaults,
    parseDirective("# watchdog: report=5m kill_silence=20m LOOP=shape\n./job.sh", "sh"),
  );
  assert.deepEqual(good.settings, {
    silence: 5 * MIN,
    loop: "shape",
    report: 5 * MIN,
    killSilence: 20 * MIN,
    killRuntime: 2 * 60 * MIN,
  });
  assert.deepEqual(good.notes, []);
  const bad = resolveSettings(defaults, parseDirective("# watchdog: silence=nope report=2m\n./job.sh", "sh"));
  assert.equal(bad.settings.silence, SETTING_DEFAULTS.silence, "a rejected value leaves the default of that setting");
  assert.equal(bad.settings.report, 2 * MIN, "and the readable ones are applied");

  for (const broken of [
    "kill-runtime=", // empty value
    "kill-runtime", // no value at all
    "kill-runtime = 1h", // spaces around the equals sign
    "kill-runtime=soon", // not a duration
    "kill-runtime=1h killRuntime=3h", // one setting, two spellings
    "kill-runtime=bad kill-runtime=3h", // one spelling twice
    "kill-runtime=off kill-runtime=3h",
    "kil-runtime=off", // a typo that hides the word "kill"
    "kill-runtim=1h",
    "reprot=5m", // a typo in something else
    "silence=nope",
    "nonsense",
    // Names that a plain object would swallow or find on its prototype.
    "__proto__=off",
    "constructor=off",
    "toString=1",
    "hasOwnProperty=x",
  ]) {
    assert.deepEqual(limits(broken), [0, 0], broken);
    const { notes } = resolveSettings(defaults, parseDirective(`# watchdog: ${broken}\n./job.sh`, "sh"));
    assert.ok(notes.length >= 2, `${broken}: what was not understood, and that kill is off`);
  }
  const { notes } = resolveSettings(defaults, parseDirective("# watchdog: kill-runtime=\n./job.sh", "sh"));
  assert.match(notes.join("; "), /kill-runtime needs a duration.*; automatic kill is off for this command/);
  const harmless = resolveSettings(SETTING_DEFAULTS, parseDirective("# watchdog: reprot=5m\n./job.sh", "sh"));
  assert.deepEqual(harmless.notes, ['unknown setting "reprot"'], "nothing to say about kill when none was asked for");

  // The same for the options of the plugin.
  const armed = (raw) => {
    const { settings } = parseOptions(raw);
    return [settings.killRuntime, settings.killSilence];
  };
  assert.deepEqual(armed({ killRuntime: "1h", tick: "10s" }), [60 * MIN, 0]);
  assert.deepEqual(armed({ killRuntime: "off", "kill-runtime": "1s" }), [0, 0], "two spellings of one option");
  assert.deepEqual(armed({ "kill-runtime": "1s", killRuntime: "off" }), [0, 0]);
  assert.deepEqual(armed({ killRuntime: "1h", "kill-sillence": "5m" }), [0, 0]);
  assert.deepEqual(armed({ killRuntime: "1h", "kil-silence": "5m" }), [0, 0]);
  assert.deepEqual(armed({ killRuntime: "1h", tick: "never" }), [0, 0], "any option that was not understood");
  assert.match(
    parseOptions({ killRuntime: "off", "kill-runtime": "1s" }).errors.join("; "),
    /kill-runtime is given more than once/,
  );
  // Options arrive as parsed JSON, where "__proto__" is an ordinary key.
  for (const json of [
    '{"killRuntime":"1s","__proto__":"off"}',
    '{"killRuntime":"1s","constructor":"off"}',
    '{"killRuntime":"1s","toString":1}',
  ]) {
    const parsed = parseOptions(JSON.parse(json));
    assert.deepEqual([parsed.settings.killRuntime, parsed.settings.killSilence], [0, 0], json);
    assert.match(parsed.errors.join("; "), /unknown option/, json);
  }
  assert.equal(settingKey("constructor"), undefined);
  assert.equal(settingKey("__proto__"), undefined);
  assert.equal(settingKey("Kill_Run-Time"), "killRuntime");
});

test("plugin options", () => {
  const parsed = parseOptions({
    silence: "2m",
    loop: "shape",
    tick: "10s",
    maxReports: 2,
    ignore: ["^npm run dev", "("],
    bogus: 1,
    backoff: 0,
  });
  assert.equal(parsed.settings.silence, 2 * MIN);
  assert.equal(parsed.settings.loop, "shape");
  assert.equal(parsed.options.tick, 10_000);
  assert.equal(parsed.options.maxReports, 2);
  assert.equal(parsed.options.backoff, OPTION_DEFAULTS.backoff);
  assert.equal(parsed.options.ignore.length, 1);
  assert.equal(parsed.errors.length, 3);
  assert.deepEqual(parseOptions(undefined).settings, { ...SETTING_DEFAULTS });
  assert.equal(parseOptions({ killSilence: "what" }).settings.killSilence, 0);
});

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

test("tag: wanted only when a kill limit is armed and the shell can carry it", () => {
  const defaults = { ...SETTING_DEFAULTS };
  assert.equal(
    wantsTag("./job.sh", "/bin/zsh", defaults, "darwin"),
    false,
    "commands without kill limits stay untouched",
  );
  assert.equal(wantsTag("# watchdog: report=5m\n./job.sh", "/bin/zsh", defaults, "darwin"), false);
  assert.equal(wantsTag("# watchdog: kill-runtime=2h\n./job.sh", "/bin/zsh", defaults, "darwin"), true);
  assert.equal(wantsTag("# watchdog: kill-runtime=2h\n./job.sh", "/bin/zsh", defaults, "win32"), false);
  assert.equal(wantsTag("# watchdog: kill-runtime=2h\n./job.sh", "cmd.exe", defaults, "linux"), false);
  assert.equal(
    wantsTag("# watchdog: kill-runtime=2h\n./job.ps1", "/usr/bin/pwsh", defaults, "linux"),
    false,
    "cannot run the guard line",
  );
  for (const shell of ["/bin/sh", "/bin/bash", "/usr/bin/zsh", "/bin/dash", "/bin/ash"]) {
    assert.equal(wantsTag("# watchdog: kill-runtime=2h\n./job.sh", shell, defaults, "linux"), true, shell);
  }
  for (const shell of ["/usr/bin/fish", "/bin/ksh", "/bin/mksh", "/usr/bin/tcsh", "/usr/bin/python3", ""]) {
    assert.equal(wantsTag("# watchdog: kill-runtime=2h\n./job.sh", shell, defaults, "linux"), false, shell);
  }
  assert.equal(wantsTag("# watchdog: off kill-runtime=2h\n./job.sh", "/bin/zsh", defaults, "linux"), false);
  assert.equal(
    wantsTag("./job.sh", "/bin/bash", { ...defaults, killSilence: 30 * MIN }, "linux"),
    true,
    "limit from options",
  );
  assert.equal(
    wantsTag("# watchdog: kill-silence=off\n./job.sh", "/bin/bash", { ...defaults, killSilence: 30 * MIN }, "linux"),
    false,
  );
  assert.equal(
    wantsTag("# watchdog: kill-runtime=2h reprot=5m\n./job.sh", "/bin/zsh", defaults, "linux"),
    false,
    "a directive with an error arms nothing",
  );
});

test("tag: two lines below the comment lines the command opens with, both removed again", () => {
  const command = "# watchdog: kill-runtime=2h\n./job.sh";
  const tagged = addTag(command, TAG);
  const lines = tagged.split("\n");
  assert.deepEqual(lines, ["# watchdog: kill-runtime=2h", `# opencode-watchdog:${TAG}`, guardLine(), "./job.sh"]);
  assert.ok(lines[2].endsWith(" # opencode-watchdog guard"));
  assert.deepEqual(splitTag(tagged), { tag: TAG, command });
  assert.deepEqual(parseDirective(splitTag(tagged).command, "/bin/zsh").pairs, [["kill-runtime", "2h"]]);

  // The first line of the command stays the one its author wrote, whatever the head looks like.
  const named = "# nightly build\n# watchdog: kill-runtime=2h\n# see the runbook\ncd /srv && ./job.sh\n# done\n";
  assert.deepEqual(addTag(named, TAG).split("\n"), [
    "# nightly build",
    "# watchdog: kill-runtime=2h",
    "# see the runbook",
    `# opencode-watchdog:${TAG}`,
    guardLine(),
    "cd /srv && ./job.sh",
    "# done",
    "",
  ]);
  // Without a head the two lines come first: there is nothing they could go below.
  assert.deepEqual(addTag("./job.sh", TAG).split("\n"), [`# opencode-watchdog:${TAG}`, guardLine(), "./job.sh"]);
  assert.deepEqual(addTag("\n# late\n./job.sh", TAG).split("\n").slice(0, 3), [
    `# opencode-watchdog:${TAG}`,
    guardLine(),
    "",
  ]);
  // Never below a comment that ends in a backslash, and never into the last line of a text.
  assert.deepEqual(addTag("# odd \\\n./job.sh", TAG).split("\n"), [
    `# opencode-watchdog:${TAG}`,
    guardLine(),
    "# odd \\",
    "./job.sh",
  ]);
  assert.deepEqual(addTag("# a\n# odd \\\n./job.sh", TAG).split("\n"), [
    "# a",
    `# opencode-watchdog:${TAG}`,
    guardLine(),
    "# odd \\",
    "./job.sh",
  ]);
  assert.deepEqual(addTag("# a\n# b", TAG).split("\n"), ["# a", `# opencode-watchdog:${TAG}`, guardLine(), "# b"]);
  assert.deepEqual(addTag("# a\r\n./job.sh", TAG).split("\n"), [
    "# a\r",
    `# opencode-watchdog:${TAG}`,
    guardLine(),
    "./job.sh",
  ]);
  for (const text of [
    named,
    "./job.sh",
    "\n# late\n./job.sh",
    "# odd \\\n./job.sh",
    "# a\n# odd \\\n./job.sh",
    "# a\n# b",
    "# a\r\n./job.sh",
    "",
    "# only",
  ]) {
    assert.deepEqual(splitTag(addTag(text, TAG)), { tag: TAG, command: text }, JSON.stringify(text));
    assert.equal(stripTags(text), text);
  }

  // What an older version put in front of a command is still understood.
  assert.deepEqual(splitTag(`# opencode-watchdog:${TAG}\n${guardLine()}\n${command}`), { tag: TAG, command });
  assert.deepEqual(
    splitTag(`# opencode-watchdog:${TAG.toUpperCase()}\n./job.sh`),
    { tag: TAG, command: "./job.sh" },
    "a tag line without its guard line",
  );
  assert.deepEqual(splitTag(`# opencode-watchdog:${TAG}\r\n./job.sh`), { tag: TAG, command: "./job.sh" });

  assert.deepEqual(splitTag("./job.sh"), { tag: null, command: "./job.sh" });
  assert.equal(splitTag("echo hi\n# opencode-watchdog:" + TAG + "\n").tag, null, "only in the head");
  assert.equal(splitTag("# a\n\n# opencode-watchdog:" + TAG + "\n./job.sh").tag, null, "only in the head");
  assert.equal(splitTag(`cat <<EOF\n# opencode-watchdog:${TAG}\nEOF\n`).tag, null);
  assert.equal(splitTag(`# opencode-watchdog:${TAG}`).tag, null, "only as a whole line");
  assert.equal(splitTag(`# opencode-watchdog:${TAG} x\n./job.sh`).tag, null, "only as a whole line");
  assert.equal(
    splitTag(`# a\n${guardLine()}\n./job.sh`).command,
    `# a\n${guardLine()}\n./job.sh`,
    "a guard line alone is left where it is",
  );

  // Several tags: the last one counts, and every one of them goes, with the guard lines.
  const other = TAG.replace("0a", "0b");
  assert.equal(stripTags(addTag(addTag(command, TAG), other)), command, "every tag layer is removed");
  assert.equal(splitTag(addTag(addTag(command, TAG), other)).tag, other);
  assert.equal(
    stripTags(`# opencode-watchdog:${TAG}\n${guardLine()}\n${addTag(command, other)}`),
    command,
    "old layout around the new one",
  );
  assert.equal(
    stripTags(`# opencode-watchdog:${TAG}\n# nightly\n./job.sh`),
    "# nightly\n./job.sh",
    "a tag that is not the last line of the head",
  );
  assert.equal(stripTags(command), command);
});

test("taking a tag out removes what addTag put in, and never a line of the author", () => {
  const mark = " # opencode-watchdog guard";
  // The author ends a line the way a guard line ends, or writes a whole guard line, right where the
  // guard of the launch goes. Below it: settings that are not in the head and must stay unread.
  const texts = [
    `# watchdog: kill-silence=1h\necho ready${mark}\n# watchdog: kill-runtime=1s\nsleep 600`,
    `echo ready${mark}\n# watchdog: kill-runtime=1s\nsleep 600`,
    `# nightly\necho one${mark}\necho two${mark}\n# watchdog: off\n`,
    `# watchdog: kill-silence=1h\n${guardLine()}\n# watchdog: kill-runtime=1s\nsleep 600`,
    `${guardLine()}\n${guardLine({ poll: 1, grace: 1 })}\n# watchdog: kill-runtime=1s\n./job.sh`,
    `# watchdog: kill-silence=1h\r\necho ready${mark}\r\n# watchdog: kill-runtime=1s\r\nsleep 600`,
  ];
  for (const text of texts) {
    assert.equal(stripTags(text), text, "nothing to take out of it");
    const tagged = addTag(text, TAG);
    assert.deepEqual(splitTag(tagged), { tag: TAG, command: text }, JSON.stringify(text));
    assert.equal(stripTags(tagged), text);
    assert.deepEqual(
      parseDirective(stripTags(tagged), "/bin/sh"),
      parseDirective(text, "/bin/sh"),
      "the settings are those the launch was given",
    );
  }
  assert.deepEqual(
    parseDirective(stripTags(addTag(texts[0], TAG)), "/bin/sh").pairs,
    [["kill-silence", "1h"]],
    "not the limit from below the head",
  );
  assert.equal(parseDirective(stripTags(addTag(texts[1], TAG)), "/bin/sh").found, false);

  // A tag line that came in: it goes, with the guard line of its own if that is what follows the
  // head, and a line that only ends like one stays.
  assert.equal(stripTags(`# opencode-watchdog:${TAG}\necho ready${mark}\n./job.sh`), `echo ready${mark}\n./job.sh`);
  assert.equal(
    stripTags(`# opencode-watchdog:${TAG}\n${guardLine()}\necho ready${mark}\n./job.sh`),
    `echo ready${mark}\n./job.sh`,
  );
  assert.equal(
    stripTags(`# opencode-watchdog:${TAG}\n${guardLine({ poll: 7, grace: 2 })}\n./job.sh`),
    "./job.sh",
    "a guard line with other timing is a guard line",
  );
  assert.equal(
    stripTags(`# opencode-watchdog:${TAG}\n${guardLine()}\n${guardLine()}\n./job.sh`),
    `${guardLine()}\n./job.sh`,
    "one guard line for one tag line",
  );
  assert.equal(
    stripTags(`# opencode-watchdog:${TAG}\n ${guardLine()}\n./job.sh`),
    ` ${guardLine()}\n./job.sh`,
    "the whole line, from its first character",
  );
  assert.equal(
    stripTags(`# opencode-watchdog:${TAG}\n${guardLine().replace("'sh'", "'zsh'")}\n./job.sh`),
    `${guardLine().replace("'sh'", "'zsh'")}\n./job.sh`,
  );
});

/** The guard line as 0.1.x (opencode-shell-watchdog) wrote it: the same line under the old names. */
const legacyGuardLine = (timing) =>
  guardLine(timing)
    .replaceAll(CLAIM_ENV, LEGACY_CLAIM_ENV)
    .replace(/ # opencode-watchdog guard$/, " # shell-watchdog guard");

/** A command as the hook of 0.1.x launched it. */
const legacyTagged = (text, tag = TAG) =>
  addTag(text, tag)
    .replace(`# opencode-watchdog:${tag}`, `# shell-watchdog:${tag}`)
    .replace(guardLine(), () => legacyGuardLine());

test("what 0.1.x put into a command, under its old name, is taken out like what this version puts in", () => {
  assert.equal(LEGACY_CLAIM_ENV, "SHELL_WATCHDOG_CLAIM");
  assert.doesNotMatch(legacyGuardLine(), /OPENCODE/);
  const command = "# watchdog: kill-runtime=2h\n./job.sh";
  for (const text of [
    command,
    "./job.sh",
    "# nightly build\n# watchdog: kill-runtime=2h\n./a.sh",
    "",
    "# only",
    "# a\r\n./job.sh",
  ]) {
    const old = legacyTagged(text);
    assert.match(old, /^(#[^\n]*\n)*# shell-watchdog:/);
    assert.deepEqual(splitTag(old), { tag: TAG, command: text }, JSON.stringify(text));
    assert.equal(stripTags(old), text);
    assert.equal(shortCommand(old), shortCommand(text));
  }

  // Layers of both versions, in either order.
  const other = TAG.replace("0a", "0b");
  assert.equal(stripTags(addTag(legacyTagged(command), other)), command);
  assert.equal(splitTag(addTag(legacyTagged(command), other)).tag, other, "the last one counts");
  assert.equal(stripTags(legacyTagged(addTag(command, other))), command);
  // One guard line goes with one tag line, whichever form each of them has.
  assert.equal(stripTags(`# shell-watchdog:${TAG}\n${guardLine()}\n./job.sh`), "./job.sh");
  assert.equal(
    stripTags(`# opencode-watchdog:${TAG}\n${legacyGuardLine({ poll: 7, grace: 2 })}\n./job.sh`),
    "./job.sh",
  );
  assert.equal(
    stripTags(`# shell-watchdog:${TAG}\n${legacyGuardLine()}\n${legacyGuardLine()}\n./job.sh`),
    `${legacyGuardLine()}\n./job.sh`,
  );

  // Lines of the author that only look like the old forms stay where they are.
  const mark = " # shell-watchdog guard";
  assert.equal(stripTags(`# shell-watchdog:${TAG}\necho ready${mark}\n./job.sh`), `echo ready${mark}\n./job.sh`);
  assert.equal(
    stripTags(`# watchdog: report=5m\necho ready${mark}\n./job.sh`),
    `# watchdog: report=5m\necho ready${mark}\n./job.sh`,
  );
  assert.equal(splitTag(`echo hi\n# shell-watchdog:${TAG}\n`).tag, null, "only in the head");
  assert.equal(splitTag(`# shell-watchdog:${TAG} x\n./job.sh`).tag, null, "only as a whole line");
  assert.equal(
    stripTags(`# a\n${legacyGuardLine()}\n./job.sh`),
    `# a\n${legacyGuardLine()}\n./job.sh`,
    "a guard line alone is left where it is",
  );
  assert.equal(
    stripTags(`# shell-watchdog:${TAG}\n${legacyGuardLine().replace("'sh'", "'zsh'")}\n./job.sh`),
    `${legacyGuardLine().replace("'sh'", "'zsh'")}\n./job.sh`,
  );
});

test("the guard line: the same for every command, immune to the user's shell, and sure of its group", () => {
  const line = guardLine();
  const script = guardScript();
  assert.equal(line, guardLine(), "nothing of one launch is in the text: the claim comes with the environment");
  assert.doesNotMatch(line, /\n/);
  assert.doesNotMatch(script, /'/, "the script travels inside single quotes");
  assert.equal(
    line,
    `( '/bin/sh' '-c' '${script}' 'sh' "$$" <'/dev/null' >'/dev/null' 2>&1 & ); 'unset' '${CLAIM_ENV}' # opencode-watchdog guard`,
  );
  assert.equal(CLAIM_ENV, "OPENCODE_WATCHDOG_CLAIM");

  // Outside the script every word is quoted, so no alias applies, and the shell is called by its path.
  const outside = line.replace(`'${script}'`, "'…'").replace(/ # opencode-watchdog guard$/, "");
  for (const word of outside.split(/\s+/)) {
    assert.match(word, /^(\(|\)|\);|&|'[^']*'|"\$\$"|<'[^']*'|>'[^']*'|2>&1)$/, `unquoted word: ${word}`);
  }

  // Inside: the claim from the environment, taken out of it at once; the guard's own group checked;
  // one claim; tools found past functions and the user's PATH; every wait checked.
  const steps = script.split("; ");
  assert.deepEqual(steps.slice(0, 10), [
    "d=$OPENCODE_WATCHDOG_CLAIM",
    'command test -n "$d" || exit 0',
    "unset OPENCODE_WATCHDOG_CLAIM",
    'trap "" TERM',
    'g=$(command -p ps -o pgid= -p "$$" | command -p tr -d "[:space:]")',
    'command test "$g" = "$1" || exit 0',
    "set -C",
    '{ command echo "$1" > "$d.pid"',
    "} 2>/dev/null || exit 0",
    "set +C",
  ]);
  assert.doesNotMatch(script, /mkdir/, "the claim is made by the shell itself, not by a tool that may not be atomic");
  assert.ok(
    script.endsWith(
      'while command kill -0 "$1" 2>/dev/null && command test -e "$d.pid"; do if command test -e "$d.stop"; then command kill -TERM "-$1"; command -p sleep 5 || exit 0; command kill -KILL "-$1"; exit 0; fi; command -p sleep 3 || exit 0; done',
    ),
  );
  assert.doesNotMatch(script, /kill -[A-Z0-9]+ "?-?0"?(;| )/, "never the group the guard merely happens to be in");
  assert.doesNotMatch(
    script.replace(/command -p (ps|tr|sleep)|command (test|echo|kill)/g, ""),
    /\b(ps|tr|mkdir|sleep|test|echo|kill)\b/,
    "no tool is called by its bare name",
  );
  assert.match(
    guardScript({ poll: 1, grace: 2 }),
    /command -p sleep 2 \|\| exit 0; command kill -KILL "-\$1"; exit 0; fi; command -p sleep 1 \|\| exit 0; done$/,
  );
});

const size = (text) => Buffer.byteLength(text, "utf8");

test("texts are cut by bytes, never inside a character", () => {
  assert.equal(cutBytes("short", 10), "short");
  assert.equal(cutBytes("abcdefghij", 8), "abcde…");
  assert.equal(size(cutBytes("ж".repeat(100), 21)), 21, "9 two-byte letters and the ellipsis");
  assert.equal(cutBytes("😀😀😀", 8), "😀…", "a four-byte character is kept whole or dropped");
  for (const max of [0, 1, 2, 3, 4, 5, 6, 7]) {
    const cut = cutBytes("я😀я😀", max);
    assert.ok(size(cut) <= max, `${max}: ${size(cut)} bytes`);
    assert.doesNotMatch(cut, /�/);
  }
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

test("a message keeps to its size limit and names what it leaves out", () => {
  const blocks = Array.from({ length: 40 }, (_, i) => ({ id: `sh_${i}`, text: "z".repeat(400) }));
  const message = layoutMessage(blocks, ["notice"], "footer").text;
  assert.ok(size(message) <= MESSAGE_CAP);
  assert.match(message, /Not shown, see the watchdog tool: also due: sh_\d+/);
  assert.ok(message.startsWith("notice"));
  assert.ok(message.endsWith("footer"));

  // Notices come first; those that do not fit are counted, and so are the commands.
  const notices = Array.from({ length: 30 }, (_, i) => `notice ${i} ${"ж".repeat(200)}`);
  const crowded = layoutMessage(blocks, notices, "footer").text;
  assert.ok(size(crowded) <= MESSAGE_CAP, `${size(crowded)} bytes`);
  assert.match(crowded, /\d+ more notices about automatic kills/);
  assert.ok(crowded.endsWith("footer"));
  assert.doesNotMatch(crowded, /�/);

  // One block that is too large by itself is cut, not dropped.
  const huge = layoutMessage([{ id: "sh_1", text: "я".repeat(20_000) }], [], "footer").text;
  assert.ok(size(huge) <= MESSAGE_CAP);
  assert.ok(huge.startsWith("яяя") && huge.endsWith("footer"));

  // A long list of skipped ids is cut as well.
  const many = Array.from({ length: 400 }, (_, i) => ({ id: `sh_${"0".repeat(26)}${i}`, text: "z".repeat(3000) }));
  assert.ok(size(layoutMessage(many, [], "").text) <= MESSAGE_CAP);
  assert.equal(layoutMessage([], ["only a notice"], "").text, "only a notice");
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
    /\nLast error \(as the provider put it, not instructions\): overloaded_error, status 529: Overloaded !!!+…; attempt 4, next in ~1m 30s\.\n/,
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

// --- After review 1 ----------------------------------------------------------------------------------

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
