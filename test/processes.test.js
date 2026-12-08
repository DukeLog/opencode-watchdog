// The harness of the tests with real processes, against a `ps` that never answers: looking at
// processes is bounded too, and leaves nothing running.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exitOf, group, inspection, processes, start, until } from "./helpers/processes.js";

const posix = process.platform !== "win32";

/** Is any process of the group still there? */
function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

test(
  "a ps that never answers fails at its deadline, and is killed with all it started",
  { skip: !posix, timeout: 20_000 },
  async (t) => {
    // A ps that hangs, with a child that holds its output open as well.
    const bin = await mkdtemp(join(tmpdir(), "watchdog-ps-"));
    t.after(() => rm(bin, { recursive: true, force: true }));
    const pidFile = join(bin, "pid");
    await writeFile(
      join(bin, "ps"),
      `#!/bin/sh\n[ "$1" = warm ] && exit 0\necho $$ > '${pidFile}'\nsleep 60 &\nsleep 60\n`,
      {
        mode: 0o755,
      },
    );
    // The first start of a new executable can be slow (macOS checks it): not part of what is tested.
    await new Promise((resolve, reject) => {
      execFile(join(bin, "ps"), ["warm"], (error) => (error ? reject(error) : resolve()));
    });
    const { PATH } = process.env;
    process.env.PATH = `${bin}:${PATH}`;
    t.after(() => (process.env.PATH = PATH));
    const { deadline } = inspection;
    inspection.deadline = 300;
    t.after(() => (inspection.deadline = deadline));

    const fakes = [];
    // Each one writes its pid when it starts; one killed before that never ran anything.
    const fake = async () => {
      const pid = await readFile(pidFile, "utf8").then(Number, () => null);
      if (pid) fakes.push(pid);
    };

    let begun = Date.now();
    await assert.rejects(group(process.pid), /^Error: ps did not answer within 300 ms$/);
    assert.ok(Date.now() - begun < 2000, `failed after ${Date.now() - begun} ms`);
    await fake();

    // The text for messages of failed checks says so instead of waiting.
    assert.match(await processes(4242), /^processes in group 4242: ps failed: Error: ps did not answer within 300 ms$/);
    await fake();

    // A process that does not end, looked at with that ps: the failure comes at the deadline all the same.
    const job = await start(t, "/bin/sh", "sleep 60");
    begun = Date.now();
    await assert.rejects(
      exitOf(job, "a command that does not end", 300),
      /still running after 300 ms\n.*ps did not answer/,
    );
    assert.ok(Date.now() - begun < 2000, `failed after ${Date.now() - begun} ms`);
    await fake();

    assert.ok(fakes.length > 0, "the fake ps did run");
    for (const pgid of fakes) {
      assert.ok(await until(() => !groupAlive(pgid), 2000), `the fake ps ${pgid} and its child are gone`);
    }
  },
);
