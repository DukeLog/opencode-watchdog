// The plugin entry against a fake OpenCode context: what it registers, and what it leaves behind.

import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import plugin from "../src/index.js";
import { CLAIM_ENV, guardLine, splitTag } from "../src/guard.js";
import { CHILD_EVENTS } from "../src/subagent.js";

// The plugin keeps the claims of guards under the state directory: give it one of its own here.
const STATE = mkdtempSync(join(tmpdir(), "watchdog-state-"));
process.env.XDG_STATE_HOME = STATE;
// Every server process has a part of its own in there.
const claims = () => join(STATE, "opencode-watchdog", "claims", sharedState().space);
after(() => rmSync(STATE, { recursive: true, force: true }));
import { follow, sleep } from "../src/stream.js";
import { sharedState } from "../src/watchdog.js";

function fakeContext({ directory, options = {}, failHook = false, failTool = false, failHookDispose = false } = {}) {
  const ctx = {
    options: { tick: "30s", ...options },
    app: { version: "test" },
    location: { directory },
    hooks: [],
    tools: [],
    disposed: [],
    streams: [],
    event: {
      subscribe({ types, signal }) {
        ctx.streams.push({ types, signal });
        // eslint-disable-next-line require-yield -- a stream that stays silent until it is aborted
        return (async function* () {
          await new Promise((resolve) => {
            signal.addEventListener("abort", resolve, { once: true });
          });
        })();
      },
    },
    shell: {
      async hook(name, run) {
        if (failHook) throw new Error("hooks are not available");
        ctx.hooks.push({ name, run });
        if (failHookDispose) {
          return {
            dispose() {
              ctx.disposed.push("hook (failed)");
              throw new Error("the hook cannot be removed");
            },
          };
        }
        return { dispose: async () => void ctx.disposed.push("hook") };
      },
    },
    tool: {
      async transform(edit) {
        if (failTool) throw new Error("tools are not available");
        edit({ add: (tool) => ctx.tools.push(tool) });
        return { dispose: async () => void ctx.disposed.push("tool") };
      },
    },
    session: {
      get: async () => null,
      synthetic: async () => {},
      active: async () => {
        ctx.active += 1;
        return { data: {} };
      },
    },
    active: 0,
  };
  return ctx;
}

/** The plugin's timers never keep a process alive, so a test that waits for one has to. */
async function keepingAlive(run) {
  const hold = setInterval(() => {}, 1000);
  try {
    return await run();
  } finally {
    clearInterval(hold);
  }
}

const instancesAt = (directory) => [...sharedState().instances].filter((inst) => inst.dir === directory);

test("setup registers the hook, the tool and one instance; cleanup takes all of it back", async () => {
  const ctx = fakeContext({ directory: "/index-1" });
  const cleanup = await plugin.setup(ctx);
  assert.equal(plugin.id, "opencode-watchdog");
  assert.deepEqual(
    ctx.hooks.map((hook) => hook.name),
    ["create.before"],
  );
  assert.equal(instancesAt("/index-1").length, 1);
  assert.match(sharedState().space, /^[0-9a-f-]{36}$/);
  assert.equal(instancesAt("/index-1")[0].claims, claims());
  assert.ok(existsSync(claims()), "the claims directory is made at setup");
  assert.equal(ctx.streams.length, 1);
  assert.deepEqual(ctx.streams[0].types, [
    "shell.created",
    "shell.exited",
    "shell.deleted",
    "session.created",
    "session.moved",
    "session.deleted",
    ...CHILD_EVENTS,
  ]);
  assert.equal(
    ctx.streams[0].types.some((type) => /delta|streamed|synthetic|durable|status/.test(type)),
    false,
    "nothing whose rate is not bounded",
  );

  const [tool] = ctx.tools;
  assert.equal(tool.name, "watchdog");
  assert.deepEqual(tool.options, { pinned: true });
  assert.equal(tool.input.additionalProperties, false);
  // Code Mode shows the first paragraph only, cut at about 500 characters: the launch syntax has to
  // be in it, whole.
  const [firstParagraph] = tool.description.split("\n\n");
  assert.doesNotMatch(firstParagraph, /\n/);
  assert.ok(firstParagraph.length <= 480, `${firstParagraph.length} characters`);
  for (const example of [
    '"# watchdog: report=5m"',
    '"# watchdog: silence=30m"',
    '"# watchdog: kill-runtime=2h kill-silence=20m"',
    '"# watchdog: off"',
  ]) {
    assert.ok(firstParagraph.includes(example), example);
  }
  assert.match(firstParagraph, /Call with no arguments to list what is watched, or with "id" \(sh_… or ses_…\)/);
  assert.match(firstParagraph, /and your subagents/);
  assert.match(
    tool.description,
    /\n\nSubagents you start are watched from their events[^\n]*loop \("on" or "off"\), snooze and off\./,
  );
  assert.match(
    firstParagraph,
    /a comment line under a first comment naming the job/,
    "where the line goes, so that lists of commands stay readable",
  );
  assert.match(
    tool.description,
    /\n# nightly build of the docs\n# watchdog: report=10m silence=off\n\.\/build\.sh\n/,
    "one whole example",
  );
  const listed = await tool.execute({}, { sessionID: "ses_index" });
  assert.match(listed.content, /No shell command or subagent of this session is being watched/);
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(ctx.active, 1, "subagents at work are asked for once, at setup");

  await cleanup();
  assert.deepEqual(ctx.disposed.sort(), ["hook", "tool"]);
  assert.equal(instancesAt("/index-1").length, 0);
  assert.equal(ctx.streams[0].signal.aborted, true);
});

test("the hook gives every launch of a kill-limited command a guard and a claim of its own", async () => {
  const ctx = fakeContext({ directory: "/index-2" });
  const cleanup = await plugin.setup(ctx);
  const launch = (command, env = { PATH: "/bin" }) => ({ command, shell: "/bin/zsh", env: { ...env } });
  try {
    const [{ run }] = ctx.hooks;
    const plain = launch("./job.sh");
    await run(plain);
    assert.deepEqual(plain, launch("./job.sh"), "no kill limit: neither the command nor its environment is touched");
    const directed = launch("# watchdog: report=5m\n./job.sh");
    await run(directed);
    assert.deepEqual(directed, launch("# watchdog: report=5m\n./job.sh"));

    const text = "# watchdog: kill-runtime=2h\n./job.sh";
    const first = launch(text);
    const second = launch(text);
    await run(first);
    await run(second);
    const tags = [splitTag(first.command), splitTag(second.command)];
    assert.match(tags[0].tag, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.notEqual(tags[0].tag, tags[1].tag);
    assert.deepEqual(
      tags.map((split) => split.command),
      [text, text],
    );
    assert.deepEqual(first.command.split("\n"), [
      "# watchdog: kill-runtime=2h",
      `# opencode-watchdog:${tags[0].tag}`,
      guardLine(),
      "./job.sh",
    ]);

    // A command that opens with a name for itself keeps that name as its first line.
    const named = launch(`# nightly build\n${text}`);
    await run(named);
    const mark = splitTag(named.command);
    assert.deepEqual(named.command.split("\n"), [
      "# nightly build",
      "# watchdog: kill-runtime=2h",
      `# opencode-watchdog:${mark.tag}`,
      guardLine(),
      "./job.sh",
    ]);
    assert.equal(mark.command, `# nightly build\n${text}`);
    assert.equal(named.env[CLAIM_ENV], join(claims(), mark.tag));
    assert.deepEqual(
      first.env,
      { PATH: "/bin", [CLAIM_ENV]: join(claims(), tags[0].tag) },
      "the claim travels in the environment only",
    );
    assert.equal(second.env[CLAIM_ENV], join(claims(), tags[1].tag));

    // The already tagged text launched once more, with the old claim still in the environment (as a
    // child of the first command would have it): neither the old id nor the old claim is taken over.
    const again = launch(first.command, first.env);
    await run(again);
    const fresh = splitTag(again.command);
    assert.notEqual(fresh.tag, tags[0].tag);
    assert.equal(again.command.match(/# opencode-watchdog:/g).length, 1);
    assert.equal(fresh.command, text);
    assert.equal(again.env[CLAIM_ENV], join(claims(), fresh.tag));

    // The same without a kill limit: tag lines and claim are simply removed.
    const unlimited = launch(first.command.replace("kill-runtime=2h", "report=5m"), first.env);
    await run(unlimited);
    assert.deepEqual(unlimited, launch("# watchdog: report=5m\n./job.sh"));

    for (const split of [...tags, mark, fresh])
      assert.equal(sharedState().issued.get(split.tag).claim, join(claims(), split.tag));
  } finally {
    sharedState().issued.clear();
    await cleanup();
  }

  // After cleanup the hook of the old instance does nothing.
  const late = launch("# watchdog: kill-runtime=2h\n./job.sh");
  await ctx.hooks[0].run(late);
  assert.deepEqual(late, launch("# watchdog: kill-runtime=2h\n./job.sh"));
});

test("a kill limit from the plugin options gives every command a guard", async () => {
  const ctx = fakeContext({ directory: "/index-3", options: { killRuntime: "6h" } });
  const cleanup = await plugin.setup(ctx);
  try {
    const event = { command: "./job.sh", shell: "/bin/bash", env: {} };
    await ctx.hooks[0].run(event);
    assert.equal(splitTag(event.command).command, "./job.sh");
    assert.notEqual(splitTag(event.command).tag, null);
    assert.equal(event.env[CLAIM_ENV], join(claims(), splitTag(event.command).tag));
    const off = { command: "# watchdog: kill-runtime=off\n./job.sh", shell: "/bin/bash", env: {} };
    await ctx.hooks[0].run(off);
    assert.deepEqual(off, { command: "# watchdog: kill-runtime=off\n./job.sh", shell: "/bin/bash", env: {} });
  } finally {
    sharedState().issued.clear();
    await cleanup();
  }
});

test("a registration that fails leaves nothing behind", async () => {
  const noTool = fakeContext({ directory: "/index-4", failTool: true });
  await assert.rejects(plugin.setup(noTool), /tools are not available/);
  assert.deepEqual(noTool.disposed, ["hook"], "the hook that was already registered is removed");
  assert.equal(instancesAt("/index-4").length, 0);
  assert.equal(noTool.streams.length, 0, "no event stream was opened");

  const noHook = fakeContext({ directory: "/index-5", failHook: true });
  await assert.rejects(plugin.setup(noHook), /hooks are not available/);
  assert.deepEqual(noHook.disposed, []);
  assert.equal(noHook.tools.length, 0);
  assert.equal(instancesAt("/index-5").length, 0);
  assert.equal(noHook.streams.length, 0);
});

test("sleep leaves no listener on the signal, however often it is used", async () => {
  const controller = new AbortController();
  await keepingAlive(async () => {
    for (let i = 0; i < 40; i++) await sleep(1, controller.signal);
  });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);

  const waiting = sleep(60_000, controller.signal);
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);
  controller.abort();
  await waiting;
  await sleep(60_000, controller.signal); // already aborted: returns at once
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("the event stream is reopened when it ends or fails, and dropped on abort", async () => {
  const controller = new AbortController();
  const seen = [];
  const errors = [];
  let opened = 0;
  const ctx = {
    event: {
      subscribe({ signal }) {
        opened += 1;
        const round = opened;
        return (async function* () {
          if (round === 1) return; // the stream just ends
          if (round === 2) throw new Error("connection lost");
          yield { type: "shell.created", round };
          await new Promise((resolve) => {
            signal.addEventListener("abort", resolve, { once: true });
          });
        })();
      },
    },
  };
  const done = follow(
    ctx,
    ["shell.created"],
    controller.signal,
    (event) => seen.push(event),
    (error) => errors.push(error.message),
    { firstDelay: 1 },
  );
  await keepingAlive(async () => {
    const deadline = Date.now() + 5000;
    while (!seen.length && Date.now() < deadline) {
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
    }
  });
  assert.deepEqual(seen, [{ type: "shell.created", round: 3 }]);
  assert.deepEqual(errors, ["connection lost"]);
  assert.equal(opened, 3);
  controller.abort();
  await done;
  assert.equal(opened, 3, "nothing is reopened after the abort");
});

test("cleanup can run twice, and a disposer that fails does not keep the others from running", async () => {
  const ctx = fakeContext({ directory: "/index-6", failHookDispose: true });
  const cleanup = await plugin.setup(ctx);
  assert.equal(instancesAt("/index-6").length, 1);
  await cleanup();
  assert.deepEqual(ctx.disposed, ["hook (failed)", "tool"], "the tool is removed after the hook failed to be");
  assert.equal(instancesAt("/index-6").length, 0);
  assert.equal(ctx.streams[0].signal.aborted, true);
  await cleanup();
  assert.deepEqual(ctx.disposed, ["hook (failed)", "tool"], "a second cleanup disposes nothing again");
  assert.equal(instancesAt("/index-6").length, 0);
});

const settle = () =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/**
 * An event source on fake timers: subscribe() is answered by the next of the given rounds, and the
 * (fake) time of every subscription is kept. A round is "fail", or a list of events after which the
 * stream ends.
 */
function scriptedSource(rounds) {
  const opened = [];
  const ctx = {
    event: {
      subscribe() {
        opened.push(Date.now());
        const round = rounds[opened.length - 1] ?? "fail";
        if (round === "fail") throw new Error("connection lost");
        return (async function* () {
          yield* round;
        })();
      },
    },
  };
  return { ctx, opened };
}

test("a stream that keeps failing is opened again after 1s, 2s, 4s and so on, never more than 30s apart", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { ctx, opened } = scriptedSource([]);
  const controller = new AbortController();
  const errors = [];
  const done = follow(
    ctx,
    ["shell.created"],
    controller.signal,
    () => {},
    (error) => errors.push(error.message),
  );
  await settle();
  const delays = [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000];
  for (const delay of delays) {
    const count = opened.length;
    t.mock.timers.tick(delay - 1);
    await settle();
    assert.equal(opened.length, count, `not before ${delay} ms`);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(opened.length, count + 1, `but after ${delay} ms`);
  }
  assert.deepEqual(
    opened.slice(1).map((at, index) => at - opened[index]),
    delays,
  );
  assert.equal(errors.length, opened.length);
  controller.abort();
  await done;
});

test("an event resets the pause to the first one; an abort during a pause ends following at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  // Three failures, then a stream with one event that ends, then failures again.
  const { ctx, opened } = scriptedSource(["fail", "fail", "fail", [{ type: "shell.created" }]]);
  const controller = new AbortController();
  const seen = [];
  const done = follow(
    ctx,
    ["shell.created"],
    controller.signal,
    (event) => seen.push(event),
    () => {},
  );
  await settle();
  for (const delay of [1000, 2000, 4000, 1000, 2000]) {
    t.mock.timers.tick(delay);
    await settle();
  }
  assert.deepEqual(opened, [0, 1000, 3000, 7000, 8000, 10_000], "after the event: 1s, then 2s again");
  assert.deepEqual(seen, [{ type: "shell.created" }]);

  // Now it waits 4s; the abort does not wait for that.
  let ended = false;
  void done.then(() => (ended = true));
  controller.abort();
  await settle();
  assert.equal(ended, true, "following ends without any time passing");
  assert.equal(getEventListeners(controller.signal, "abort").length, 0, "and leaves no listener behind");
  t.mock.timers.runAll();
  await settle();
  assert.equal(opened.length, 6, "nothing is opened after the abort");
});
