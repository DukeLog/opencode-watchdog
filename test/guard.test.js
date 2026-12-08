import assert from "node:assert/strict";
import { test } from "node:test";
import { SETTING_DEFAULTS, parseDirective } from "../src/settings.js";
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
import { shortCommand } from "../src/core.js";

const MIN = 60_000;
const TAG = "0a1b2c3d-1111-2222-3333-444455556666";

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
