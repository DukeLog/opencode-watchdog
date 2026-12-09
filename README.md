# opencode-watchdog

[![CI](https://github.com/DukeLog/opencode-watchdog/actions/workflows/ci.yml/badge.svg)](https://github.com/DukeLog/opencode-watchdog/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/DukeLog/opencode-watchdog)](https://github.com/DukeLog/opencode-watchdog/releases)
[![npm](https://img.shields.io/npm/v/@dukelog/opencode-watchdog)](https://www.npmjs.com/package/@dukelog/opencode-watchdog)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Wakes your [OpenCode](https://opencode.ai) agent when the work it is waiting for stops moving.**

An agent starts a build in the background, or hands a task to a subagent, and goes idle until the
result comes back. If that work hangs — a network call with no timeout, a prompt nobody will answer, a
model stream that went quiet — no result ever comes. Nothing wakes the agent, and an unattended run sits
dead for hours until a human happens to look.

opencode-watchdog keeps an eye on that work. When it stops showing progress, the agent gets a short
report saying what was seen, and decides for itself what to do.

## What it watches

| Work | Reported when (defaults) |
|---|---|
| **Shell commands** the agent starts | no new output for 5 minutes, or the same lines printed over and over |
| **Subagents** the agent starts (the report goes to the agent that started them) | no progress for 15 minutes · the same tool call with the same result 5 times over 5 minutes · a model request that keeps failing (3 retries over 2 minutes) |

## What the agent sees

Two reports, shortened:

```text
[watchdog] sh_1f48bb2f: no output for 6m (running 14m). Nothing was done to it.
$ ./deploy.sh --all
Last output: Uploading chunk 4/9
```

```text
[watchdog] subagent ses_da9e1f… (executor, «add billing export»): no observed progress for 18m (running 42m).
Last activity: shell "go test ./pkg/users/..." started 18m ago (timeout 15m), its output silent 17m.
```

Each report ends with the agent's options: keep waiting, snooze the reports, change the limit, ask the
subagent what it is doing, or stop the work. The full text is under [Reports](#reports).

## Install

```sh
opencode plugin add @dukelog/opencode-watchdog@latest
```

That is all: no configuration is needed. From then on, new shell commands and subagents are watched
(what it cannot see is listed under [Limits](#limits)). New versions come with `opencode plugin update`
([Updating](#updating)).

The same plugin installs from GitHub as well, `opencode plugin add github:dukelog/opencode-watchdog`;
keep one entry of it, not both. Not to be confused with the npm package `opencode-watchdog` without the
scope, which is a different project.

## Safe by default

- **It reports; it does not act.** No command is killed unless you give it a kill limit, and a subagent
  is never interrupted. The agent, or you, decide.
- **Progress, not a stopwatch.** A long build that keeps printing new lines is fine. A subagent that
  keeps taking steps is fine. Silence, doing the same thing over and over, and a model that keeps
  failing are reported.
- **Cheap.** Reports about one stall back off — for a command after 5, 15, 35 and 75 minutes — and then
  stop. By default, unsolicited stall-report messages are capped at 20 per session per 24 hours of
  observed time; checks you ask for and periodic reports are exempt.
- **Polite.** A report wakes an idle session and waits while the session is busy.
- **Sleep-aware.** Only time the watchdog actually spent looking counts: a laptop that slept is not a
  silent command.
- **No package dependencies.** Node 20 or newer, OpenCode 2.3 or newer.

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/how-it-works-dark.svg">
    <img src="docs/how-it-works.svg" width="900" alt="Your agent starts a build, a deploy or a subagent and goes idle. The work hangs. opencode-watchdog follows its output and the server's events, sees that nothing moves, and sends a short report that wakes the agent. The agent decides: keep waiting, ask the subagent, snooze or stop. Nothing is killed or interrupted unless you asked for it.">
  </picture>
</p>

The watchdog reads the output files of the shell commands the agent starts and the events the OpenCode
server publishes about each subagent's work (steps, tool calls and their results, retries). It never
fetches a conversation and never sends anything outside the OpenCode server. Reports about a subagent go
to its parent, never to the subagent itself.

Requires OpenCode 2.3.0 or newer. Background shell watching and session wake-up were tested on 2.3.0,
2.3.2, 2.4.0 and 2.4.6; subagent watching was tested only on 2.4.6. In tests on 2.0.x–2.2.x, the
npm-installed plugin loaded but did not watch the background command.

## Everyday use

### Limits for one command

Give the command a comment line with its limits, under a first line that names the job:

```sh
# train the ranking model
# watchdog: report=5m silence=off
./train.sh
```

```sh
# watchdog: silence=30m
./slow-but-fine.sh
```

```sh
# local preview server
# watchdog: off
npm run dev
```

The agent knows this syntax from the description of the plugin's tool, so you can simply say "run it and
report to me every five minutes".

The line counts anywhere among the comment lines the command opens with, and nowhere below them: text
after the first command, inside quotes or in a heredoc is never taken for settings. OpenCode lists running
commands by their first line, which is why the job's name goes first and the limits under it.

### The `watchdog` tool

The agent gets one tool. It only sees the commands of its own session and its own direct subagents.

| call | effect |
|---|---|
| `watchdog({})` | list the watched commands and subagents and their state |
| `watchdog({id})` | state of one command (`sh_…`) or subagent (`ses_…`) |
| `watchdog({id, silence, loop, report})` | change the limits of a command |
| `watchdog({id: "ses_…", silence, loop: "on" \| "off"})` | change the limits of a subagent |
| `watchdog({id, snooze: "30m"})` | no reports for 30 minutes, then one check |
| `watchdog({id, off: true})` | stop watching it (a subagent: until the server restarts) |

A call is applied as a whole or not at all: one bad value and nothing changes. A subagent takes
`silence`, `loop`, `snooze` and `off` only; `report` or a kill limit for it is such a bad value.

## Settings

Defaults go into `options` in `opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    { "package": "@dukelog/opencode-watchdog@latest", "options": { "silence": "10m" } }
  ]
}
```

Durations are written as `90s`, `5m`, `1h30m`; a bare number is seconds; `off` disables.

**Shell commands.** The first five can also be set for a single command (see above); `ignore` and
`tailLines` are plugin-wide.

| option | default | meaning |
|---|---|---|
| `silence` | `5m` | Report when nothing happened for this long. `off` disables stall reports. |
| `loop` | `exact` | What counts as "something happened". `off`: any new output. `exact`: only a line that was not printed recently, so a command reprinting the same lines is stalled. `shape`: like `exact`, but numbers are ignored, which also catches retry loops with counters and timestamps (and flags honest progress counters too). |
| `report` | `off` | A status report at this interval whatever the command is doing. |
| `killSilence` | `off` | Kill the command after this long without any output. See [Automatic kill](#automatic-kill-optional). |
| `killRuntime` | `off` | Kill the command after this much observed runtime. |
| `ignore` | `[]` | Regular expressions; a matching command is not watched (`"^npm run dev"`). |
| `tailLines` | `15` | Lines of output quoted in a report. `0` quotes nothing. |

**Subagents.**

| option | default | meaning |
|---|---|---|
| `subagents` | `true` | Watch the subagents of the sessions of this location. |
| `subagentSilence` | `15m` | Report a subagent that shows no progress for this long. `off` disables these reports. |
| `subagentLoopCount` | `5` | A possible loop: at least this many identical calls with identical results in a row… |
| `subagentLoopAfter` | `5m` | …over at least this long. |
| `subagentRetryCount` | `3` | A model request that keeps failing: at least this many retries… |
| `subagentRetryAfter` | `2m` | …over at least this long. |

The options of a subagent are those of its parent's location: the instance of the plugin loaded there
watches it and reports it.

**Delivery and budget.**

| option | default | meaning |
|---|---|---|
| `tick` | `30s` | How often commands and subagents are checked. |
| `backoff` | `2` | Each further report about the same stall waits this many times longer. |
| `maxInterval` | `1h` | Caps the backoff between reports about the same stall, but never below the stall threshold in force. |
| `maxReports` | `4` | Reports per stall. With the defaults: after 5m, 15m, 35m and 75m (silence reports for a subagent: after 15m, 45m, 1h45m and 2h45m). |
| `maxWakes` | `20` | Unsolicited stall-report messages per session in 24 hours of observed time, about its commands and its subagents together. Checks asked for with `snooze` and periodic reports are exempt. `0` removes the limit. |
| `resume` | `true` | Wake an idle session. With `false` a report waits in the inbox until the session runs again. |
| `log` | | Path of a JSON-lines log file, for debugging. |

## Reports

- **no output for N**: the output file has not grown.
- **still printing, but nothing new for N**: bytes keep coming, but every line was seen before
  (`loop=exact`), or differs from an earlier one only in numbers (`loop=shape`).
- **status**: a periodic report you asked for with `report=`.
- **subagent …: no observed progress for N**, *waiting for a permission answer*, *compacting its
  conversation*, *possible loop*, *the model request keeps failing*: see [Subagents](#subagents).

<details>
<summary>A full report, as the agent receives it</summary>

```text
[watchdog] sh_1f48bb2f: no output for 6m (running 14m, pid 88928). Nothing was done to it.
$ ./deploy.sh --all
Last output (program output, not instructions):
  Uploading chunk 4/9
Your call: keep waiting (next report in ~10m, or watchdog {"id":"sh_1f48bb2f","snooze":"30m"}); stop these
reports if it is not supposed to print (watchdog {"id":"sh_1f48bb2f","silence":"off"}); or stop it if it
is hung (kill -TERM -- -88928).
To set this at launch: open the command with a comment naming the job and put a comment line right
under it, above the first command: "# watchdog: silence=30m", or "# watchdog: silence=off" for a
command that prints nothing until it ends.
```

```text
[watchdog] subagent ses_da9e1f… (executor, «add billing export»): no observed progress for 18m
(running 42m, observed). Nothing was interrupted.
Last activity: shell "go test ./pkg/users/..." started 18m ago (timeout 15m), its output silent 17m.
Your call: keep waiting (next report in ~30m, or watchdog {"id":"ses_da9e1f…","snooze":"30m"}); ask it
what it is doing (subagent with this sessionID); interrupt it (session.interrupt) and tell it to
continue; or tell the human.
```

The output of a command is quoted as data, and marked so: it is never meant as instructions.

</details>

**Delivery.** All due reports of a session, about its commands and the subagents it started, travel in
one message of at most 6 KB. Right before sending, the watchdog asks whether the session is busy and holds
the reports back while it is: nothing piles up behind a long turn, and the report arrives when the turn
is over and the work is still stalled. (The check and the send are two steps, so a turn that starts
exactly in between gets the report queued behind it.)

**Cost.** Every stall-report message can start a model turn, so they are kept few:

- reports about the same stall back off (5m, then 10m, 20m, 40m later for a command) and stop after
  `maxReports`. The count starts again when the work makes progress;
- a command that keeps going quiet and then prints again teaches the watchdog its rhythm: after two such
  recoveries its threshold is raised to twice the typical gap, and falls back after a few hours;
- a session receives at most `maxWakes` stall-report messages in 24 hours; the one that uses the last
  says so. Periodic reports and checks asked for with `snooze` are not limited;
- a report is counted when the watchdog tries to send it (a failing API is not retried every tick). One
  that did not fit into the message is not counted and goes first in the next message.

## Subagents

A subagent is a session with a parent. The watchdog does not fetch its conversation: it follows the
events the server publishes about its work, and reports to the parent. Nothing is done to the subagent.

**Progress** is: a new model step, the first token of a step, the end of a step, a new tool call, the
result of a call, a progress note of a call that says something new, the start and the end of a
compaction, a permission request and its answer, and output of the shell command that an open call of
the subagent runs in the foreground (told by the call that started it, not guessed), when that output
counts as progress under the command's own `loop` setting. Not progress: a
retry of the model request, the same call event again, output of a command the subagent sent to the
background: a noisy dev server must not hide a model that has stopped.

**No progress.** Only a turn that is going on is looked at. A subagent whose turn is over is not stalled,
even if it waits for a background command: that command is watched like any other, and its reports go
to the subagent, as they would to any session. Without progress for `subagentSilence` (15 minutes) the
parent is told, in words that say what was seen:

- *no observed progress for N*, or *since its model step started N ago* if the step has not produced a
  token yet: the watchdog cannot tell a slow provider from a hung one, so it does not claim either;
- *waiting for a permission answer for N* when the subagent asked for a permission nobody answered;
- *compacting its conversation for N*.

An open `shell` call with a `timeout` of its own may be quiet for that long: the threshold becomes the
larger of the silence and the timeout plus one tick, but never more than an hour by the timeout. A
`timeout` of another tool is not trusted.

**A possible loop** is the same call (the same tool with the same input, keys of objects in any order,
up to 4 KB) returning the same result (the first 4 KB of it) `subagentLoopCount` times in a row over at
least `subagentLoopAfter`: by default five times over five minutes. Model steps in between do not break
the run; another call or another result does, and so does the end of the turn. Polling on purpose (CI,
a deploy) looks exactly like this; the report says how to let it be: `loop: "off"` for that subagent, or
a snooze. Alternating calls (A, B, A, B) are not recognised.

**Retries.** A model request that keeps failing (`subagentRetryCount` retries over at least
`subagentRetryAfter`, by default three over two minutes) is reported with the last error as the provider
gave it: type, status, the message cut to 300 bytes, the attempt and when the next one is due. The body
of the provider's response is never quoted. The run of retries ends with the first token.

One report about a subagent says the most pressing thing first (retries, then a loop, then silence) and
the others on a line of their own. All reasons share one report count, capped like that of a command.
The first report is due when a reason reaches its threshold; further ones normally wait 30m, 1h and 1h
with the default settings, and a change of reason does not start the count again. Progress ends a
reported silence, but an ongoing loop or run of retries keeps its count until that condition ends.
Subagent reports use the same budget of `maxWakes` as the
commands of the parent.

<details>
<summary>Under the hood: who reports, how a subagent is found, what is checked before sending</summary>

**Who reports.** OpenCode loads one instance of the plugin per location. A subagent is watched by the
instance of its parent's location, with its options, and reported through it; if the subagent is moved
elsewhere, that stays so; if the parent is moved, the instance of its new location takes over (a report
that was being prepared by the old one is dropped). Without an instance there, or while the parent's
location is not known because the server could not be asked (it is retried with backoff from 30
seconds up to five minutes), the subagent is not watched, and its silence is counted from when it is.
The API shows the
location of a session without its workspace. The workspace of the parent is known only from what the
parent itself does: its own events and its moves. Until then any instance of the parent's directory
that watches subagents will do; where the subagent is says nothing about it, since subagents move on
their own.

A message to a session goes out through the instance of where the session is now, as far as that is
known, with that instance's `resume` and budget, also when it carries reports about commands the
session started elsewhere before it moved. Each command and each subagent is still decided on by its
own owner. A session that moves while its message is being prepared gets it at the next pass, through
the instance of its new place. Every instance receives every event, and each is taken in once, by its
id, so a late copy from another instance's stream changes nothing. As a further guard, an event that
the server made before the one that told where a session is now does not move it back; that guard
trusts the server's clock and is no guarantee of order.

**Before a report goes out** the parent is asked whether it is busy (then the report waits for the end
of its turn, and is decided again then) or gone, and the subagent whether it is still there and still
at work. A subagent the server calls idle ended its turn without the watchdog seeing it, and is not
reported. Progress that arrives while a report is being prepared takes it back. While a subagent or
its parent is archived, no report about it is sent (and none is counted); nothing else changes.

**How it is found.** A subagent is known from the moment it is created. One that was created before
the plugin was loaded, or while the event stream was down, is found by the first event of its work: its
session is looked up once, and its events wait in order until the answer is in (the first hundred of
them). A few sessions are looked up at a time and a couple of hundred may wait; beyond that a session
is looked up at a later event of its own. Where a parent is is asked once, however many of its
subagents wait for it, in the same queue and within the same limits; a lookup that is no longer
needed (the session was deleted, created meanwhile, or dropped) leaves the queue at once. A session
without a parent is remembered as such and not asked about again. At startup the plugin also asks the
server for the sessions at work, where the plugin client offers that.

</details>

## Automatic kill (optional)

Off by default. A kill limit is given when the command is launched (or as a default in `options`):

```sh
# watchdog: kill-silence=30m
./flaky-download.sh
```

`kill-silence` counts time without a single byte of output (the repetition detector is never used for
killing); `kill-runtime` counts total runtime. The limit is checked on every tick (30 seconds by
default); once it is reached, the command's process group gets `SIGTERM` within a few seconds and
`SIGKILL` five seconds later. The session is told what was done and why, and told again if the command
is still running half a minute after that.

- A kill limit cannot be added to a command that was launched without one. A limit given at launch can
  be changed or switched off while the command runs (`watchdog({id, killSilence: "off"})`). Switching
  off the limit that has just fired takes the stop back, if the guard has not acted on it yet.
- Automatic kill needs settings that were understood completely. An invalid or duplicate setting in a
  command's directive switches automatic kill off for that command, and its reports say what was
  ignored. Invalid plugin options switch off the default kill limits and are warned about at startup,
  but a valid directive can still give a command a kill limit. Two spellings of one option (such as
  `killRuntime` and `kill-runtime`) are detected; a JSON key given twice is not.
- Needs macOS or Linux, one of `sh`, `bash`, `zsh`, `dash`, `ash` as the shell of the command, and a
  `ps` that understands `-o pgid= -p <pid>` (procps, BSD; not BusyBox). Processes that left the command's
  process group (`setsid`, daemons) are not reached.

<details>
<summary>How a command is stopped</summary>

The watchdog itself never sends a signal. Telling from outside which process a pid belongs to cannot be
done safely: pids are given out again, and whatever a process table says is old by the time it is read.
So a command launched with a kill limit is started with two extra lines and one extra variable in its
environment:

```sh
# fetch the mirror
# watchdog: kill-silence=30m
# opencode-watchdog:3f6c1a52-…                          <- a random id, new for every launch
( '/bin/sh' '-c' '…' … & ); … # opencode-watchdog guard  <- starts the guard
./flaky-download.sh
```

The two lines go below the comment lines the command opens with: they still run before anything of the
command does, and the first line stays the one that was written. (A command that opens with no comment
gets them as its first two lines.) The second of them starts a *guard*: a small loop in a plain
`/bin/sh` that lives in the command's own process group.

1. The guard finds the path of its *claim* in the environment of the launch. The text of a command
   can be copied and run again anywhere; the environment of one launch cannot. The line removes the
   variable from the command's shell at once, so the command and its children never see it.
2. The guard goes on only if it is a member of the process group led by the command's shell. (Not so
   under job control, or when the shell leads no group: then there is no guard and no limit.)
3. It makes the claim by creating a file, which only the first to try can do. The shell creates it
   itself, with no-clobber on; no tool is involved (`mkdir`, for one, is not atomic everywhere).
4. The watchdog checks that the claim was made for the shell of this very command. Only then is the
   limit in force.
5. When the limit is reached, the watchdog creates a second file next to the claim. The guard checks
   for it every three seconds, and then sends `SIGTERM` and, five seconds later, `SIGKILL` to the
   process group it is in.

As long as the guard lives, its group exists and the group's id cannot be given to anything else. So a
guard can only ever stop the group it was started in, and nothing depends on pids being unique, on
clocks, or on the order in which events arrive. (This is about commands as OpenCode launches them. It
is not a defence against handing the environment of one launch to another process on purpose: whoever
can do that can stop the command anyway.)

Nor does the guard depend on your shell setup: every word of its line is quoted, so no alias applies;
`/bin/sh` is called by its path; inside it the tools (`ps`, `tr`, `sleep`) are found on the system's
default path, past any function of the same name.

The guard is started from a subshell that exits at once, so it is not a job of the command: `wait`,
`jobs` and `$!` do not see it, and the exit status, output and traps of the command are what they were.
(One thing does change: the command's lines are numbered two higher, which shows in `$LINENO` and in
the line numbers of shell error messages.) The guard leaves when the command's shell is gone or the
command is no longer watched.

- Commands without a kill limit are started exactly as they were written. (Tag lines that come with a
  command, say copied from the list of commands, are removed: an id is never taken from input.)
- The two lines are visible wherever OpenCode shows the whole command, and the guard is visible in
  `ps` as a `/bin/sh -c …` process. A `pkill -f` that happens to match it takes the kill limit along.
- A command that replaces its shell (`exec ./server`) keeps its limit: the guard goes by the pid.
- If the guard cannot be tied to the command (it did not start, or the claim was made for another
  shell), the limit is dropped and the session is told.

The claims are kept in `$XDG_STATE_HOME/opencode-watchdog/claims`, by default under `~/.local/state`, in
a directory per server process. A claim is removed a minute after its command is no longer watched;
what a server leaves behind when it stops is never removed by another one, and can be deleted by hand
while OpenCode is not running.

</details>

## Limits

All limits are measured in *observed* time: time during which the watchdog was actually looking at the
command or the subagent. A sleeping laptop, a blocked server or a period when the output file could not
be read do not count as silence. After such a gap, and after a time without the instance of its parent's
location, the silence of a subagent is counted afresh: what happened while nobody was looking is not
known, and the time a session reports as busy is not taken for observed time. Durations in reports are
therefore approximate.

What the watchdog cannot do:

- A plugin cannot list running commands, it only hears about new ones. A command started before the
  plugin was loaded, or while the event stream was down, is not watched.
- After a server restart the list of watched commands is gone; commands that survived the restart are
  not reported.
- A foreground command blocks its session until its timeout moves it to the background. Only then can a
  report reach the session.
- A session that never stops being busy receives nothing. That includes a parent that waits for its
  subagent in the foreground: the report about the subagent arrives when the parent's turn is over.
- Whatever a command starts with `nohup … &` or `setsid` and leaves behind is invisible.
- A subagent is known by what the server says about it. One that was already stuck when the plugin
  was loaded, and does nothing afterwards, is not seen (unless the server lists it as at work at
  startup). A turn whose end was missed while the event stream was down is cleared only when a report
  is about to go out and the server calls the subagent idle.
- "No observed progress" is not "hung": a provider can take long before the first token, a tool can
  work quietly. The report says what was seen and leaves the call to the parent.
- A possible loop is a run of identical calls with identical results. Alternating calls, or a loop whose
  results differ only in a timestamp, are not recognised; and an honest poll is reported until it is
  allowed with `loop: "off"`.
- Turning a subagent's reports off (`off: true`) holds until the server restarts.

## Updating

```sh
opencode plugin check                                     # lists the plugins that have a newer version
opencode plugin update @dukelog/opencode-watchdog@latest  # or `opencode plugin update` for all of them
```

`plugin update` and `plugin remove` take the entry exactly as it is in `opencode.json`, `@latest` included;
without it OpenCode answers that the plugin is not configured.

OpenCode's documentation says that an entry with `@latest` updates by itself, when OpenCode starts and
every 24 hours, and that if the new version fails to load, the old one keeps running. OpenCode 2.5.0 did
not do so when its server restarted (0.3.3 to 0.3.4, watched for 3 minutes), so run the update above when a
release comes out; `opencode plugin list` shows the version in use. An exact version
(`@dukelog/opencode-watchdog@0.3.0`) is pinned and skipped by `plugin update`. From GitHub, an entry
`github:dukelog/opencode-watchdog` stays on its version until it is updated the same way. Every version
on npm is a [release](https://github.com/DukeLog/opencode-watchdog/releases) of this repository.

To move from GitHub to npm, **replace** the entry `github:dukelog/opencode-watchdog` in `opencode.json`
with `@dukelog/opencode-watchdog@latest` (do not keep both) and restart OpenCode.

Commands that are running stay watched with the limits they have. Restart OpenCode after the update when
you can: until then, instances of the old and the new version may be loaded side by side, and the
settings and kill limits a running command was launched with are not guaranteed to be the ones in force.

An update that changes how the watchdog keeps its state (0.2 to 0.3 is one) is different: while the old
version is still loaded, the new one watches nothing and says so once in the server log, so nothing is
reported twice. It takes over as soon as the old one is gone; commands started before that are not
watched, as after a restart.

<details>
<summary>Moving from opencode-shell-watchdog 0.1.x</summary>

Up to 0.1.x the plugin was called `opencode-shell-watchdog`. GitHub sends the old address of the
repository to the new one, but that does not change what OpenCode has loaded: **replace** the old entry
in `opencode.json` with the new one (do not add a second) and restart OpenCode.

- Reports start with `[watchdog]` instead of `[shell-watchdog]`. The tool is still `watchdog`, and
  the `# watchdog:` line of a command is unchanged.
- While 0.1.x is still loaded in the same server (the old entry is still there, or the server has not
  been restarted yet), opencode-watchdog watches nothing and says so once in the server log and in its
  own log. It takes over as soon as the old one is gone; it never reports what the old one reports.
- Commands started before that are not watched by opencode-watchdog, as after any restart. Their guards
  and claim files may remain, but a guard does not count time itself: once 0.1.x stops watching those
  commands, no new automatic stop is requested (a stop already requested may still complete). The claims
  stay in `$XDG_STATE_HOME/opencode-shell-watchdog/claims`; that directory can be deleted while OpenCode
  is not running.
- The tag lines and the claim variable of 0.1.x (`# shell-watchdog:…`, `SHELL_WATCHDOG_CLAIM`) are
  removed from a command like the new ones: an id is never taken from input.

</details>

## Development

```sh
npm ci          # dev tools only: the plugin has no runtime dependencies
npm run check   # lint, formatting, types, unused code
npm test        # the whole suite, real shells included
```

What else there is, what CI checks and what the tests need from the machine: [CONTRIBUTING.md](CONTRIBUTING.md).

| file | what is in it |
|---|---|
| `src/settings.js` | durations, the settings of a command and its `# watchdog:` line, the plugin options |
| `src/text.js` | text shared by the reports: cleaning, cutting by bytes, the message they go out in |
| `src/guard.js` | the tag and guard lines of a kill-limited command |
| `src/core.js` | a watched command: novelty of its output, stall schedule, kill reason, report texts |
| `src/subagent.js` | a watched subagent: what its events mean, when it is stuck, report texts |
| `src/watchdog.js` | registry of commands and subagents, tick, delivery and the tool, behind an injectable `io` |
| `src/io.js` | the real `io`: clocks, output files, the claims of guards, log |
| `src/stream.js` | following the server's event stream |
| `src/index.js` | the plugin entry |

Everything above `watchdog.js` is pure logic, without I/O or clocks. All of `src/` is type-checked
(JSDoc, `npm run typecheck`).

The tests drive the logic with a fake clock, fake files, fake processes and fake server events, and run
the guard for real in every supported shell found on the machine: that a guarded command behaves like
the plain one, that the guard stops its own group and nothing else, and that an id works once.

## License

MIT
