# opencode-watchdog

A watchdog for the shell commands and the subagents an [OpenCode](https://opencode.ai) agent leaves
running.

A command that runs in the background wakes its session only when it exits. If it hangs — a network call
without a timeout, a prompt waiting for input, a retry loop — the session sleeps with it, and an
unattended run is dead until somebody pokes the chat. A subagent that hangs does the same to the agent
that started it. This plugin looks at the output of every command the agent starts and at the events of
every subagent, and when one goes quiet or keeps doing the same thing, tells the session what it sees
(about a subagent: its parent). The agent then decides what to do.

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
[watchdog] subagent ses_da9e1f… (dev-cycle-executor, «cf-500: executor»): no observed progress for 18m
(running 42m, observed). Nothing was interrupted.
Last activity: shell "go test ./pkg/users/..." started 18m ago (timeout 15m), its output silent 17m.
Your call: keep waiting (next report in ~30m, or watchdog {"id":"ses_da9e1f…","snooze":"30m"}); ask it
what it is doing (subagent with this sessionID); interrupt it (session.interrupt) and tell it to
continue; or tell the human.
```

- **It reports, it does not kill.** Killing is off unless you ask for it for a particular command. A
  subagent is never interrupted by the watchdog.
- **Signs of life, not a timeout.** New output is progress, and so is every step a subagent takes.
  Silence and doing the same thing over and over are not.
- **Limits per command and per subagent**, set when the command is launched or changed while it runs.
- **Bounded cost.** Every report is a model turn, so reports back off and are capped.

Shell commands need OpenCode 2.3 or newer (tested on 2.3.2). Subagents are watched from the session
events of the V2 server; they were taken from OpenCode 2.4.6. No dependencies.

## Install

```sh
opencode plugin add github:dukelog/opencode-watchdog
```

or clone it and point `opencode.json` at the directory:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/path/to/opencode-watchdog",
      "options": { "silence": "5m" }
    }
  ]
}
```

Nothing else is needed: every shell command started by an agent, and every subagent, is watched from
then on.

To update:

```sh
opencode plugin update github:dukelog/opencode-watchdog
```

Commands that are running stay watched with the limits they have. Restart OpenCode after the update
when you can: until then, instances of the old and the new version may be loaded side by side, and a
command can be read by an old one first. A newer instance can read an untouched record again when it
receives the same event, which is at once as a rule. But until the restart, the settings and the
automatic kill limits a command was launched with are not guaranteed to be the ones in force.

### Moving from opencode-shell-watchdog 0.1.x

Up to 0.1.x the plugin was called `opencode-shell-watchdog`. GitHub sends the old address of the
repository to the new one, but that does not change what OpenCode has loaded: **replace** the old entry
in `opencode.json` with the new one (do not add a second) and restart OpenCode.

- Reports start with `[watchdog]` instead of `[shell-watchdog]`. The tool is still `watchdog`, and
  the `# watchdog:` line of a command is unchanged.
- While 0.1.x is still loaded in the same server (the old entry is still there, or the server has not
  been restarted yet), 0.2 watches nothing and says so once in the server log and in its own log. It
  takes over as soon as the old one is gone; it never reports what the old one reports.
- Commands started before that are not watched by 0.2, as after any restart. Their kill limits stay with
  the guards 0.1.x gave them, and the claims of those guards stay in
  `$XDG_STATE_HOME/opencode-shell-watchdog/claims` (see [Kill](#kill)); that directory can be deleted
  while OpenCode is not running.
- The tag lines and the claim variable of 0.1.x (`# shell-watchdog:…`, `SHELL_WATCHDOG_CLAIM`) are
  removed from a command like the new ones: an id is never taken from input.

## Settings

Defaults go into `options`. Each of the first five can be overridden for a single command.

| option | default | meaning |
|---|---|---|
| `silence` | `5m` | Report when nothing happened for this long. `off` disables all stall reports. |
| `loop` | `exact` | What counts as "something happened". `off`: any new output. `exact`: only a line that was not printed recently — so a command reprinting the same lines is stalled. `shape`: like `exact`, but numbers are ignored, which also catches retry loops with counters and timestamps (and flags honest progress counters too). |
| `report` | `off` | A status report at this interval whatever the command is doing. |
| `killSilence` | `off` | Kill the command after this long without any output. See [Kill](#kill). |
| `killRuntime` | `off` | Kill the command after this much observed runtime. |
| `tick` | `30s` | How often commands and subagents are checked. |
| `backoff` | `2` | Each further report about the same stall waits this many times longer. |
| `maxInterval` | `1h` | Longest wait between reports about the same stall. |
| `maxReports` | `4` | Reports per stall. With the defaults: after 5m, 15m, 35m and 75m (a subagent: after 15m, 45m, 1h45m and 2h45m). |
| `maxWakes` | `20` | Stall reports per session in 24 hours, about its commands and its subagents together. `0` removes the limit. |
| `tailLines` | `15` | Lines of output quoted in a report. `0` quotes nothing. |
| `resume` | `true` | Wake an idle session. With `false` a report waits in the inbox until the session runs again. |
| `ignore` | `[]` | Regular expressions; a matching command is not watched (`"^npm run dev"`). |
| `log` | | Path of a JSON-lines log file, for debugging. |
| `subagents` | `true` | Watch the subagents of the sessions of this location. See [Subagents](#subagents). |
| `subagentSilence` | `15m` | Report a subagent that shows no progress for this long. `off` disables these reports. |
| `subagentLoopCount` | `5` | A possible loop: at least this many identical calls with identical results in a row… |
| `subagentLoopAfter` | `5m` | …over at least this long. |
| `subagentRetryCount` | `3` | A model request that keeps failing: at least this many retries… |
| `subagentRetryAfter` | `2m` | …over at least this long. |

Durations are written as `90s`, `5m`, `1h30m`; a bare number is seconds; `off` disables.

The options of a subagent are those of its parent's location: it is the instance of the plugin loaded
there that watches it and reports it.

## Limits for one command

Give the command a comment line with the limits:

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

So "run it and report to me every five minutes" is something you can simply say to the agent: it knows
this syntax from the description of the plugin's tool.

The line counts anywhere among the comment lines the command opens with, and nowhere below them: text
after the first command, inside quotes or in a heredoc is never taken for settings. It may be the very
first line, but OpenCode lists running commands by their first line, so a list of commands that all
start with `# watchdog: …` says nothing. That is why the agent is told to name the job on the first
line and to put the limits under it.

## The `watchdog` tool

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

## What a report means

- **no output for N** — the output file has not grown.
- **still printing, but nothing new for N** — bytes keep coming, but every line was seen before
  (`loop=exact`), or differs from an earlier one only in numbers (`loop=shape`).
- **status** — a periodic report you asked for with `report=`.
- **subagent …: no observed progress for N** — see [Subagents](#subagents) for this and the others:
  *waiting for a permission answer*, *compacting its conversation*, *possible loop*, *the model request
  keeps failing*.

All due commands of a session, and all due subagents it started, travel in one message of at most 6 KB.
What does not fit is named in a short line and comes first in the next message: a report counts, for
the backoff and the caps, only when it went out. The watchdog asks whether the
session is busy right before it sends, and holds the report back while it is: nothing piles up behind a
long turn, and the report arrives when the turn is over and the command is still stalled. The check and
the send are two steps, so a turn that starts exactly in between gets the report queued behind it.

To keep a hung command from costing a turn every few minutes:

- reports about the same stall back off (5m, then 10m, 20m, 40m later) and stop after `maxReports`.
  The count starts again when the command makes progress in the sense of its `loop` setting: with
  `exact`, a line it has not printed recently; with `off`, any output;
- a command that keeps going quiet and then prints again teaches the watchdog its rhythm: after two such
  recoveries the threshold for that command is raised to twice the typical gap, and falls back after a
  few hours;
- a session receives at most `maxWakes` stall reports in 24 hours. The report that uses the last one
  says so. Periodic reports and checks asked for with `snooze` are not limited.

## Subagents

A subagent is a session with a parent. Nothing of it is read: the watchdog follows the events the
server publishes about its work, and reports to the parent — never to the subagent itself, and nothing
is done to it.

**Progress** is: a new model step, the first token of a step, the end of a step, a new tool call, the
result of a call, a progress note of a call that says something new, the start and the end of a
compaction, a permission request and its answer, and new output of the shell command that an open call
of the subagent runs in the foreground (told by the call that started it, not guessed). Not progress: a
retry of the model request, the same call event again, output of a command the subagent sent to the
background — a noisy dev server must not hide a model that has stopped.

**No progress.** Only a turn that is going on is looked at. A subagent whose turn is over is not stalled,
even if it waits for a background command: that command is watched like any other, and its reports go
to the subagent, as they would to any session. Without progress for `subagentSilence` (15 minutes) the
parent is told, in words that say what was seen:

- *no observed progress for N*, or *since its model step started N ago* if the step has not produced a
  token yet — the watchdog cannot tell a slow provider from a hung one, so it does not claim either;
- *waiting for a permission answer for N* when the subagent asked for a permission nobody answered;
- *compacting its conversation for N*.

An open `shell` call with a `timeout` of its own may be quiet for that long: the threshold becomes the
larger of the silence and the timeout plus one tick, but never more than an hour by the timeout. A
`timeout` of another tool is not trusted.

**A possible loop** is the same call — the same tool with the same input, keys of objects in any order,
up to 4 KB — returning the same result (the first 4 KB of it) `subagentLoopCount` times in a row over at
least `subagentLoopAfter`: by default five times over five minutes. Model steps in between do not break
the run; another call or another result does, and so does the end of the turn. Polling on purpose (CI,
a deploy) looks exactly like this; the report says how to let it be: `loop: "off"` for that subagent, or
a snooze. Alternating calls (A, B, A, B) are not recognised.

**Retries.** A model request that keeps failing — `subagentRetryCount` retries over at least
`subagentRetryAfter`, by default three over two minutes — is reported with the last error as the
provider gave it: type, status, the message cut to 300 bytes, the attempt and when the next one is due.
The body of the provider's response is never quoted. The run of retries ends with the first token.

One report about a subagent says the most pressing thing first (retries, then a loop, then silence) and
the others on a line of their own. Its reports back off and are capped like those of a command, one
count for all of these reasons, starting from the threshold (15m, then 30m, 1h, 1h later); a change of
reason does not start the count again, progress does. They use the same budget of `maxWakes` as the
commands of the parent.

**Who reports.** OpenCode loads one instance of the plugin per location. A subagent is watched by the
instance of its parent's location, with its options, and reported through it; if the subagent is moved
elsewhere, that stays so; if the parent is moved, the instance of its new location takes over (a report
that was being prepared by the old one is dropped). Without an instance there, or while the parent's
location is not known because the server could not be asked (it is asked again, at most every five
minutes), the subagent is not watched, and its silence is counted from when it is. The API shows the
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
of its turn, and is decided again then), archived or gone, and the subagent whether it is still there
and still at work. A subagent the server calls idle ended its turn without the watchdog seeing it, and
is not reported. Progress that arrives while a report is being prepared takes it back.

**Archived.** While a parent or a subagent is archived, the subagent is not watched (its time stands
still) and nothing is said about it. It is not forgotten: when the session is restored, watching goes
on, and its silence is counted from then. Only a deleted session is forgotten for good.

**How it is found.** A subagent is known from the moment it is created. One that was created before
the plugin was loaded, or while the event stream was down, is found by the first event of its work: its
session is looked up once, and its events wait in order until the answer is in (the first hundred of
them). A few sessions are looked up at a time and a couple of hundred may wait; beyond that a session
is looked up at a later event of its own. Where a parent is is asked once, however many of its
subagents wait for it, in the same queue and within the same limits; a lookup that is no longer
needed (the session was deleted, created meanwhile, or dropped) leaves the queue at once. A session
without a parent is remembered as such and not asked about again. At startup the plugin also asks the
server for the sessions at work, where the plugin client offers that.

## Kill

Off by default. A kill limit is given when the command is launched (or as a default in `options`):

```sh
# watchdog: kill-silence=30m
./flaky-download.sh
```

`kill-silence` counts time without a single byte of output (the repetition detector is never used for
killing); `kill-runtime` counts total runtime. When a limit is reached, the command's process group gets
`SIGTERM` within a few seconds and `SIGKILL` five seconds later. The session is told what was done and
why, and told again if the command is still running half a minute after that.

### How a command is stopped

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
5. When the limit is reached, the watchdog creates a second file next to the claim. The guard sees
   it, and sends `SIGTERM` and then `SIGKILL` to the process group it is in.

As long as the guard lives, its group exists and the group's id cannot be given to anything else. So a
guard can only ever stop the group it was started in, and nothing depends on pids being unique, on
clocks, or on the order in which events arrive. (This is about commands as OpenCode launches them. It
is not a defence against handing the environment of one launch to another process on purpose — whoever
can do that can stop the command anyway.)

Nor does the guard depend on your shell setup: every word of its line is quoted, so no alias applies;
`/bin/sh` is called by its path; inside it the tools (`ps`, `tr`, `sleep`) are found on the system's
default path, past any function of the same name.

The guard is started from a subshell that exits at once, so it is not a job of the command: `wait`,
`jobs` and `$!` do not see it, and the exit status, output and traps of the command are what they were.
(One thing does change: the command's lines are numbered two higher, which shows in `$LINENO` and in
the line numbers of shell error messages.) The guard leaves when the command's shell is gone or the
command is no longer watched.

What follows from that:

- A kill limit cannot be added to a command that was launched without one. A limit given at launch can
  be changed or switched off while the command runs (`watchdog({id, killSilence: "off"})`). Switching
  off the limit that has just fired takes the stop back, if the guard has not acted on it yet.
- Commands without a kill limit are started exactly as they were written. (Tag lines that come with a
  command, say copied from the list of commands, are removed: an id is never taken from input.)
- The two lines are visible wherever OpenCode shows the whole command, and the guard is visible in
  `ps` as a `/bin/sh -c …` process. A `pkill -f` that happens to match it takes the kill limit along.
- A command that replaces its shell (`exec ./server`) keeps its limit: the guard goes by the pid.
- If the guard cannot be tied to the command — it did not start, or the claim was made for another
  shell — the limit is dropped and the session is told.
- Automatic kill needs settings that were understood completely. A typo, a missing value or the same
  key twice in the directive (or in the plugin options) switches automatic kill off for that command,
  and the first report says what was ignored.

Needs macOS or Linux, one of `sh`, `bash`, `zsh`, `dash`, `ash` as the shell of the command, and a
`ps` that understands `-o pgid= -p <pid>` (procps, BSD; not BusyBox). The claims are kept in
`$XDG_STATE_HOME/opencode-watchdog/claims`, by default under `~/.local/state`, in a directory per
server process. A claim is removed a minute after its command is no longer watched; what a server
leaves behind when it stops is never removed by another one, and can be deleted by hand while OpenCode
is not running. Processes that left the command's process group (`setsid`, daemons) are not reached.

## Time

All limits are measured in *observed* time: time during which the watchdog was actually looking at the
command or the subagent. A sleeping laptop, a blocked server or a period when the output file could not
be read do not count as silence. After such a gap, and after a time without the instance of its parent's
location, the silence of a subagent is counted afresh: what happened while nobody was looking is not
known, and the time a session reports as busy is not taken for observed time. Durations in reports are
therefore approximate.

## Limits of the approach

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

## Development

```sh
npm test
```

| file | what is in it |
|---|---|
| `src/core.js` | the logic without I/O: settings, novelty of output, report schedule, texts, the guard line, what the events of a subagent mean |
| `src/watchdog.js` | registry of commands and subagents, tick, delivery and the tool, behind an injectable `io` |
| `src/io.js` | the real `io`: clocks, output files, the claims of guards, log |
| `src/stream.js` | following the server's event stream |
| `src/index.js` | the plugin entry |

The tests drive the logic with a fake clock, fake files, fake processes and fake server events, and run the guard for real
in every supported shell found on the machine: that a guarded command behaves like the plain one, that
the guard stops its own group and nothing else, and that an id works once.

## License

MIT
