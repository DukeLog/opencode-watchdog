# Security policy

## Supported versions

Only the latest [release](https://github.com/DukeLog/opencode-watchdog/releases) gets fixes: what
`@dukelog/opencode-watchdog@latest` installs. Check that the problem is still there in it, if you can.

## Reporting a vulnerability

Do not open a public issue. Report it privately: **Security** tab → **Report a vulnerability**
([direct link](https://github.com/DukeLog/opencode-watchdog/security/advisories/new)). If that button
is missing, open an issue that only asks for a private contact, with no details.

Say what an attacker can do and how: the plugin and OpenCode versions, the OS and shell, and the
command or steps that show it.

You will get an acknowledgement, and a confirmed problem is fixed in a new release with an advisory
that credits you, unless you would rather not be named. The project is kept in spare time, so no
response time is promised, but security reports come first.

## Scope

The plugin runs inside the OpenCode server, with its permissions. It:

- reads the output files of the shell commands the agent starts, and the server's events about
  subagents;
- sends text to sessions: its reports and the answers of its `watchdog` tool;
- can stop a command's process group, through the guard started with the command, only when that
  command was given a kill limit;
- writes claim files under `$XDG_STATE_HOME/opencode-watchdog/claims`, and a log only when the `log`
  option is set;
- makes no network calls of its own.

In scope is anything that breaks these bounds, for example: a signal reaching a process outside the
group of a kill-limited command, or any process without a kill limit; one session seeing or changing
the commands of another through the `watchdog` tool; reports going to the wrong session; claim files
that other users can read or create.

Out of scope: OpenCode itself, the model, and the commands the agent runs; anyone who can already run
commands as you or edit your `opencode.json`.
