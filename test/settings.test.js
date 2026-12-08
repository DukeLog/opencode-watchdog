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

const MIN = 60_000;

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

test("directive: a line with no value, and whitespace around the value", () => {
  const empty = parseDirective("# watchdog:\n./x", "sh");
  assert.deepEqual([empty.found, empty.pairs, empty.errors], [true, [], []], "found, with nothing in it");
  assert.equal(parseDirective("# watchdog:   \t \n./x", "sh").found, true, "whitespace only is no value either");
  assert.deepEqual(parseDirective("#  watchdog \t:\t report=5m \t\n./x", "sh").pairs, [["report", "5m"]]);
  assert.equal(
    parseDirective("# watchdog: report=5m\rmore\n./x", "sh").found,
    false,
    "a carriage return inside the value",
  );
  assert.equal(parseDirective("# watchdog:\r report=5m\n./x", "sh").found, true, "a carriage return before it");
});

test("directive: reading a line takes time linear in its length", () => {
  // A long run of whitespace before a carriage return once took quadratic time (seconds at this size).
  const line = `# watchdog:${" ".repeat(200_000)}x\ry`;
  const started = performance.now();
  assert.equal(parseDirective(`${line}\n./x`, "sh").found, false);
  assert.ok(performance.now() - started < 1000, "read in well under a second");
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
