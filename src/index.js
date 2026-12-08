// @ts-check
// opencode-watchdog — OpenCode V2 server plugin.
//
// A shell command left running in the background wakes its session only when it exits, and a subagent
// that hangs leaves its parent waiting. This plugin watches the output of every command an agent starts
// and the events of every subagent, and when one goes silent or keeps repeating itself, tells the
// session (of a subagent: its parent) what it sees. The agent decides what to do; nothing is killed
// unless a kill limit was given for that command when it was launched, and no subagent is interrupted.

import { randomUUID } from "node:crypto";
import { parseOptions } from "./settings.js";
import { CHILD_EVENTS } from "./subagent.js";
import { createIO } from "./io.js";
import { follow } from "./stream.js";
import {
  addInstance,
  beforeCreate,
  discoverActive,
  errorText,
  handleEvent,
  removeInstance,
  sharedState,
  tick,
  toolCall,
} from "./watchdog.js";

/** @typedef {import("./watchdog.js").Instance} Instance */

/** @typedef {{ dispose?: () => unknown } | null | undefined} Registration what the server gives back for a hook or a tool */

/**
 * The tool as it is registered.
 * @typedef {object} ToolSpec
 * @property {string} name
 * @property {string} description
 * @property {object} input JSON schema of its arguments
 * @property {{ pinned: boolean }} options
 * @property {(input: unknown, context: { sessionID: string }) => Promise<{ content: string }>} execute
 */

/**
 * The plugin context, as far as this plugin uses it.
 * @typedef {object} PluginContext
 * @property {unknown} [options] the entry of the plugin in opencode.json: checked by parseOptions
 * @property {{ directory?: string, workspaceID?: string }} [location]
 * @property {{ version?: unknown }} [app]
 * @property {{ hook(name: "create.before", run: (event: Parameters<typeof beforeCreate>[3]) => void): Promise<Registration> }} shell
 * @property {{ transform(edit: (editor: { add(tool: ToolSpec): void }) => void): Promise<Registration> }} tool
 * @property {import("./watchdog.js").Context["session"]} session
 * @property {import("./stream.js").EventSource<import("./subagent.js").ServerEvent>["event"]} event
 */

// Text, reasoning and tool-input deltas are not wanted: their rate is not bounded, and they tell
// nothing that a step or a call does not.
const EVENTS = Object.freeze([
  "shell.created",
  "shell.exited",
  "shell.deleted",
  "session.created",
  "session.moved",
  "session.deleted",
  ...CHILD_EVENTS,
]);

// Code Mode shows only the first paragraph of a description, cut at about 500 characters. Everything
// the model has to know before it launches a command is therefore said there, and briefly.
const TOOL_DESCRIPTION = `Watches shell commands you leave running and your subagents: when one stalls or loops, a "[watchdog]" message arrives and you decide what to do. Set limits at launch with a comment line under a first comment naming the job: "# watchdog: report=5m" (status every 5m), "# watchdog: silence=30m", "# watchdog: kill-runtime=2h kill-silence=20m" (auto-kill, launch only), "# watchdog: off". Call with no arguments to list what is watched, or with "id" (sh_… or ses_…) to change limits.

Every shell command you start is watched. Nothing is killed automatically unless a kill limit was given at launch.

A command with limits looks like this. Lists of running commands show the first line of a command, so that line names the job:
# nightly build of the docs
# watchdog: report=10m silence=off
./build.sh
The "# watchdog:" line counts anywhere among the comment lines the command opens with, the very first line included, and nowhere below them. A command that prints nothing until it ends (output sent to a file, a result only at the end) needs "silence=off" or a "silence" longer than its run.

Settings, in the "# watchdog:" line (name=value, separated by spaces) or as arguments of this tool:
- silence: report when nothing happens for this long ("5m", "90s", "1h30m"); "off" stops stall reports
- loop: what counts as "something happened" - "exact" (a line not printed recently), "shape" (same, ignoring numbers), "off" (any output)
- report: a status report at this interval whatever the command is doing; "off" to stop
- kill-silence, kill-runtime: stop the command after this long without output / of runtime; only at launch, and this tool can then change them or switch them off
Arguments of this tool only:
- snooze: no reports for this long, then one check
- off: true - stop watching the command

Subagents you start are watched from their events, and reported to you: no progress for 15m (an open shell call gets its own timeout), the same call with the same result again and again (possible loop), or a model request that keeps failing. Nothing is done to them. For a subagent (id ses_…) this tool takes silence, loop ("on" or "off"), snooze and off. A subagent that polls on purpose (CI, a deploy) looks like a loop: answer with loop "off" or a snooze.`;

const TOOL_INPUT = {
  type: "object",
  properties: {
    id: {
      type: "string",
      description: "Shell ID (sh_...) or subagent session ID (ses_...). Omit to list what is watched for this session.",
    },
    silence: { type: "string", description: 'Stall threshold, e.g. "5m"; "off" disables stall reports.' },
    loop: {
      type: "string",
      enum: ["off", "exact", "shape", "on"],
      description: 'Commands: what counts as progress besides new bytes. Subagents: "on"/"off", report possible loops.',
    },
    report: { type: "string", description: 'Interval of unconditional status reports, e.g. "5m"; "off" to stop.' },
    killSilence: { type: "string", description: 'Change or switch "off" a kill-silence limit given at launch.' },
    killRuntime: { type: "string", description: 'Change or switch "off" a kill-runtime limit given at launch.' },
    snooze: { type: "string", description: 'No reports for this long, then one check, e.g. "30m".' },
    off: { type: "boolean", description: "true: stop watching this command (no reports, no automatic kill)." },
  },
  additionalProperties: false,
};

export default {
  id: "opencode-watchdog",

  /** @param {PluginContext} ctx */
  async setup(ctx) {
    const { options, settings, errors } = parseOptions(ctx.options);
    const io = createIO({ log: options.log });
    for (const error of errors) io.warn(`[watchdog] option ignored: ${error}`);

    const state = sharedState();
    /** @type {Instance} */
    const inst = {
      ctx,
      io,
      options,
      settings,
      dir: ctx.location?.directory,
      workspace: ctx.location?.workspaceID ?? null,
      claims: null,
      disposed: false,
    };
    const controller = new AbortController();
    /** @type {Registration[]} */
    const registrations = [];
    /** @type {NodeJS.Timeout | undefined} */
    let timer;

    const cleanup = async () => {
      removeInstance(state, inst);
      clearInterval(timer);
      controller.abort();
      for (const registration of registrations.splice(0)) {
        await Promise.resolve()
          .then(() => registration?.dispose?.())
          .catch(() => {});
      }
      io.log({ kind: "cleanup", dir: inst.dir });
    };

    try {
      // Where the guards of kill-limited commands make their claims: a directory of this server
      // process alone. Without it nothing gets a limit.
      state.space ??= randomUUID();
      inst.claims = await io.prepareClaims(state.space);

      // A command launched with a kill limit gets a guard with an id of its own in front of it.
      registrations.push(
        await ctx.shell.hook("create.before", (event) => beforeCreate(state, io, inst, event, randomUUID)),
      );

      registrations.push(
        await ctx.tool.transform((editor) => {
          editor.add({
            name: "watchdog",
            description: TOOL_DESCRIPTION,
            input: TOOL_INPUT,
            // Keep it where the model sees it without searching: the description is how the model
            // learns the launch-time syntax.
            options: { pinned: true },
            execute: async (input, context) => ({ content: await toolCall(state, io, inst, input, context.sessionID) }),
          });
        }),
      );

      addInstance(state, io, inst);
      io.log({ kind: "setup", dir: inst.dir, version: ctx.app?.version ?? null, optionErrors: errors });

      void follow(
        ctx,
        EVENTS,
        controller.signal,
        (event) => {
          try {
            handleEvent(state, io, event, inst);
          } catch (error) {
            io.log({ kind: "event-error", type: event?.type, error: errorText(error) });
          }
        },
        (error) => io.log({ kind: "subscribe-error", error: errorText(error) }),
      );
      // Subagents already at work, if the server can tell. Others are found by what they do next.
      void discoverActive(state, io, inst).catch((error) => io.log({ kind: "active-error", error: errorText(error) }));

      timer = setInterval(() => {
        tick(state, io, inst).catch((error) => io.log({ kind: "tick-error", error: String(error?.stack ?? error) }));
      }, options.tick);
      timer.unref?.();
    } catch (error) {
      // Nothing may stay behind when the plugin fails to load: no instance, hook, timer or stream.
      await cleanup();
      throw error;
    }

    return cleanup;
  },
};
