# claude-tracker

A local dashboard for people running Claude across several accounts, who keep
hitting a limit without warning and having to work out which account still has
room.

It reads the transcripts Claude Code already writes, across every config
directory you use, reconstructs the 5-hour and 7-day rate-limit windows per
account, and shows how full each one is right now — in the terminal, in the
browser, or both at once. New accounts are picked up on their own.

It also shows what each running session carries into every turn, which jobs
are waiting for a machine's shared GPU or CPU pool, and how much of your spend
goes to re-writing prompt caches that lapsed.

Sessions of other coding agents - OpenAI's Codex, Google's Gemini CLI, Qwen
Code, opencode, GitHub's Copilot CLI, Goose and Kimi Code - are followed beside
Claude's: their calls and spend, the limits they report, who is signed in, and
which are running now.

Everything stays on your machine unless you sync it with another of yours,
over ssh. There are no dependencies, no API calls, and no network access beyond
a loopback HTTP server you start yourself - and Slack or Overlook, if you set
them up.

```
  Claude Tracker                     ● live · updated 09:32:16 · 127.0.0.1:4785

  Session (5h) · work@example.com
  24% used            ████████░░░░░░░░░░░░░░░░░░░░░░░░  resets in 1h 22m

  USE NOW  personal@example.com  96% headroom  CLAUDE_CONFIG_DIR=~/.claude-personal claude

   RUNNING NOW · 3 sessions · 1 job waiting for the GPU or CPU · d for detail ─
  ● api-server           work@example.com               4s     $1.20/5m
  ● docs-site            personal@example.com           1m     $0.35/5m
  ○ nightly-job          work@example.com (bg)          12m

   ACCOUNTS ─────────────────────────────────────────────────────────────────

  ● work@example.com     max 20x                  exact · $317 · 7 sessions
    Session (5h)   ██████░░░░░░░░░░░░░░░░░  24% resets 1h 22m    plenty left
    Weekly (7d)    █░░░░░░░░░░░░░░░░░░░░░░   3% resets 6d 20h    plenty left
```

## Install

Node 22.13 or newer. No dependencies to install.

```sh
git clone https://github.com/Xaxis/claude-tracker
cd claude-tracker
npm link          # puts `claude-tracker` on your PATH
```

With a system Node, as on most Linux installs, npm's global directory belongs to
root and `npm link` fails without sudo. Link into `~/.local` instead, whose `bin`
most distributions already put on your PATH:

```sh
NPM_CONFIG_PREFIX=~/.local npm link
```

Then, from anywhere:

```sh
claude-tracker
```

That is the whole thing: terminal dashboard and web dashboard, together.
(`npm unlink -g claude-tracker` undoes it, with the same `NPM_CONFIG_PREFIX` if
you used one.)

## Use

Run it from any directory once linked:

| Command | What you get |
|---|---|
| `claude-tracker` | terminal + web dashboard together |
| `claude-tracker --open` | ...and opens the browser |
| `claude-tracker tui` | terminal only, no HTTP server |
| `claude-tracker serve --no-tui` | web only, good for leaving running |
| `claude-tracker status` | one-shot summary — fine for a shell prompt |
| `claude-tracker sessions` | what is running, the context each carries, who waits for the GPU or CPU |
| `claude-tracker agents` | other coding agents - Codex, Gemini CLI and the rest: their limits, sessions and spend |
| `claude-tracker landing` | how long commits take to reach each repository's main branch, and how long jobs queue |
| `claude-tracker machine` | what uses this machine: cores, memory and jobs by project, and why jobs wait |
| `claude-tracker priority my-app high` | who goes first on the shared CPU pool: high, normal, low or paused |
| `claude-tracker run-next 12345` | start one waiting job before all the others |
| `claude-tracker storage` | who fills the disks, and what nobody cleaned up |
| `claude-tracker plan` | what each plan costs you, against its use at API prices |
| `claude-tracker models --days 7` | where the spend went |
| `claude-tracker verify` | check the window model against your own resets |
| `claude-tracker accounts` | list accounts and their UUIDs |
| `claude-tracker label a1b2c3d4 "work"` | name an account by UUID prefix |
| `claude-tracker statusline install` | exact limit numbers, from each profile's status line |
| `claude-tracker update [on\|off]` | whether this machine updates itself, and how the last update went |
| `claude-tracker service install` | keep it running in the background from login (macOS, Linux) |
| `claude-tracker sync add me@devbox` | sync with the tracker on another machine, over ssh |
| `claude-tracker sync` | which machines it syncs with, how that is going, and which may drive this one |
| `claude-tracker sync drive laptop on` | let that machine start and answer sessions here, set priorities and clean up |
| `claude-tracker failover` | where sessions go when their account runs low |
| `claude-tracker failover on` | switch accounts automatically when one runs low |
| `claude-tracker fallback` | whether work goes on with another provider when every account is out (off until set) |
| `claude-tracker pool add me@example.com` | sign an account into a spare, to switch to |
| `claude-tracker pool add me@example.com --long` | the same with a year-long token, which every machine can share |
| `claude-tracker pool import` | take another machine's year-long tokens, piped from its `pool tokens` |
| `claude-tracker link --status` | whether this machine is linked to Overlook, what leaves it and which browsers it obeys (off until you link it) |
| `claude-tracker slack setup` | every session in Slack, a thread each: read it, answer it, drive it |

Or from inside the repo, without linking — `yarn` and `npm run` both work:

```sh
yarn start        # dashboards + open the browser
yarn tui          # terminal only
yarn web          # web only
yarn status       # one-shot summary
yarn verify
```

Pass flags through with `--`: `yarn start --port 5000`, `npm start -- --port 5000`.

Leaving it running is worth it beyond the dashboard: while it runs it samples
which account is signed into each profile, and notices new profiles appearing —
so a newly added account starts being tracked without you doing anything.
`claude-tracker service install` runs it in the background from login; opening
`claude-tracker` in a terminal then attaches to that instead of starting a
second copy.

Both dashboards run in one process off a single file watcher, so the browser and
the terminal never disagree and the transcripts are only scanned once.

Running sessions are listed at the top of both dashboards, each with the account
it is billing right now, whether it is busy, when it last did anything, and what
it has spent in the last five minutes.

**Detail** - `d` in the terminal, the Detail button (or `d`) in the browser - adds
what each session carries into every turn, its subagents at work, its jobs on
the GPU or CPU pool, the pool itself, and how much spend went to re-written
caches, all above the accounts:

```
   RUNNING NOW · 3 sessions · 1.3M context a turn in all ────────────────────
                                              context       agents ↻ last hour
  ● api-server       work@example.com         612k ██████░░ +3     ↻4 $9.10   4s
      agents: render-fix, docs ×2
      ▸ a job in render-fix waiting 9m for the GPU · next in line · behind docs-site
  ● docs-site        personal@example.com     480k ████░░░░                   1m
      ■ holds the GPU · 12m
```

Either way is remembered. With detail off, jobs waiting for the GPU or CPU still
get a word in the RUNNING NOW heading.

In the terminal dashboard: `q` quit · `r` refresh · `d` detail · `a` cycle account ·
`w` switch window · `space` pause · `↑↓`/`jk` scroll · `o` open the web
dashboard. The address in its header is a link as well: Cmd-click it in
terminals that support hyperlinks, such as iTerm2, Ghostty, kitty, WezTerm and
VS Code's.

## How it works

### Where the data comes from

Claude Code writes a JSONL transcript for every session, including subagent and
workflow turns nested several directories deep. Each assistant turn records its
model and exact token usage. `claude-tracker` walks all of it — for a typical
install that is a few thousand files and several gigabytes — and keeps a SQLite
index in `~/.claude/tracker/`. Ingest is incremental: only the bytes appended
since the last run are read, so refreshes take milliseconds.

Subagent and workflow turns matter. They are billed exactly like main-thread
turns and count against the same limits, and on a heavy install they can be most
of the spend. A tracker that only reads top-level transcripts will understate
usage badly.

### Profiles — the thing that makes multi-account work

Running several accounts on one machine means several *config directories*:
`CLAUDE_CONFIG_DIR=~/.claude-work claude`, and so on. Each is a complete,
independent Claude state tree with its own `projects/`, its own history, and its
own signed-in account.

That makes the profile the first place to look: whoever is signed into a
directory is normally who its sessions bill. Normally, not always — a running
session follows a `/login` in its profile partway through, and a background job
keeps the account it started with. How those are handled is below.

`claude-tracker` discovers every profile at runtime — `~/.claude`, any
`~/.claude-*` sibling, anything named in `CLAUDE_CONFIG_DIR`, and anything listed
in `CLAUDE_TRACKER_EXTRA_DIRS` (colon-separated). Signing a new account into a
new directory makes it appear on its own, with no configuration; the watcher
re-scans while running, so a profile created after startup is picked up too. A
profile nested inside another is skipped, so a kept copy of an old tree does not
get scanned twice.

### Which account did what

Attribution is decided **per API call, not per session**, because a session is
not tied to one account.

A `/login` moves every session in that profile, not just the one it was typed
into: sessions refused together have been seen carrying on the moment another
session signed in, on the account it signed into, though only that one session
recorded the switch. So each call is resolved at its own timestamp from the
**newest** evidence at or before it:

- **The session's own records** - the signed-in email Claude Code writes at
  start, and again when a `/login` is typed into that session.
- **Who was watched signed into its profile.** While running, the tracker
  records each profile's login as it changes, plus a heartbeat every 10
  minutes. A sighting only vouches for the stretch it was actually watching: an
  isolated old config snapshot does not get to claim the months around it.
- **The profile's other sessions** - each one's first record, and any record
  where it changed account. That is how a `/login` made elsewhere reaches a
  session that never recorded it.
- **Bridge records**, which name the account a session's remote-control bridge
  registered with. They can be days out of date, so they count only when
  nothing newer does. They carry no timestamp of their own, so each is dated by
  the line after it - one written on resume can follow hours of silence.

Ties go to the stronger kind, in that order. A session whose own record is newer
than the profile's switch keeps its account: some long-running sessions carry
on with the account they had.

Refusals and status-line readings settle the rest. When an account hits a
limit, every session on it is refused with the same reset time, and every status
line on it reads the same one - so a shared reset time names one account,
whatever each session's records say. Those groups are settled by vote, within
what is possible:

- an account never holds two overlapping windows of the same kind;
- an account that is out - for five hours or for the week - cannot take the
  call that opens a new five-hour window;
- a refused account serves nothing until its reset, beyond requests already in
  flight. If its profile made no calls until then, the session simply waited and
  carries on with the same account; if the profile carried on, it had moved.

A group nothing else settles goes to the most recent account seen in its profile
that could have held the window - never a later one, so history does not drift
onto an account signed in afterwards. Where the evidence runs out entirely, the
call is left unattributed rather than guessed at; the dashboard shows that total.

Historical attribution is imperfect by nature; the further back you look, the
more of it is inferred. It becomes exact from the moment you start running this
with the status line installed.

### Exact numbers, from the status line

Claude Code knows exactly how full each window is — the server reports it on
every response — and hands that to a profile's status-line command, if it has
one. `claude-tracker statusline install` points each profile's status line at a
small script that records those numbers for the tracker and shows them where you
work:

    work · 5h 42% 1h20 · 7d 18% 5d

With that in place, every account with a session open shows its **exact**
percentage and reset time, straight from the server — which also counts usage
this machine never sees, from claude.ai or another device. Between reports the
bar is carried forward with the calls made since. Accounts with nothing running
fall back to an estimate, marked `≈`, until their next session. Each reading
carries its window's reset time, so it is filed under the account that reset
belongs to: a session still running on an old account after a `/login` reads -
and is counted as - that old account. An idle session's status line keeps
repeating its last response's numbers, so its reading is dated to that call, not
to the render.

The installer changes only the `statusLine` key of each profile's
`settings.json`, writes a backup first, and will not replace a status line you
configured yourself unless you pass `--force`. `claude-tracker statusline
uninstall` removes it.

### Which account to use

Both dashboards and `claude-tracker status` name the account to use right now:
never one refused on any limit, preferring one already signed into a profile,
then the most headroom in its tightest window. It comes with the exact command —
`CLAUDE_CONFIG_DIR=~/.claude-personal claude`, say — which the web dashboard
copies with one click.

### Notifications

On macOS the tracker notifies you when a window reaches 80% and 95%, when a limit
is actually hit (naming the account to switch to), and when a refused account is
usable again. Only trustworthy readings alert — exact numbers, ceilings measured
from repeated refusals, or the API's own refusals — so an estimate never cries
wolf. Each alert is sent once, however many copies of the tracker are running.
Turn them off with `--no-notify` or `CLAUDE_TRACKER_NOTIFY=0`.

### Running at login

`claude-tracker service install` runs the web dashboard in the background from
login and restarts it if it stops: a per-user launchd agent on macOS, a systemd
user service on Linux. `service status` and `service uninstall` do what they
say. It matters for accuracy as much as convenience: the tracker only sees the
moment you switch accounts while it is running. The log is
`~/.claude/tracker/service.log`.

On Linux the service lives as long as your systemd user instance, which normally
stops when you last log out - taking the tracker with it while sessions left in
tmux carry on. On a machine you reach over SSH, turn on lingering so it starts
at boot and survives logout:

```sh
loginctl enable-linger
```

### Syncing machines

Running Claude on a laptop and a dev box means two trackers, each seeing half
the picture: an account's window fills from both machines, but each tracker
only counts the calls made on its own. Syncing them makes both whole. Put the
tracker on each machine, run `service install` on each, then from whichever
machine can reach the other over ssh:

```sh
claude-tracker sync add me@devbox      # what you would type after `ssh`
```

That is all. Both dashboards then show every account's usage from both
machines, the sessions running on each (marked with the machine's name), and
the account to use next wherever it is signed in. An account in use - signed
into a machine's main profile, or billing a session running there - is marked
on both: a green dot for this machine, blue for another, with the machine's
name beside it. A new call on one machine
shows on the other within a couple of seconds.

How it works:

- **One ssh connection, both ways.** The tracker that added the peer keeps
  `ssh me@devbox claude-tracker sync serve` open; that command hands the
  connection to the tracker already running there. Only one machine needs to
  reach the other - a laptop that can ssh into a dev box, where the dev box
  cannot reach the laptop, still gets everything in both directions. Nothing
  new listens on the network, and ssh does the authentication, so it needs to
  work without a password prompt: a key, or an agent holding one.
- **Evidence travels, conclusions do not.** What is copied is calls, sign-in
  records, refusals, status-line readings, sessions and accounts. Each tracker
  then attributes every call over the combined evidence itself, so both arrive
  at the same totals. A profile from another machine is stored under that
  machine's id, so `~/.claude` on the laptop and `~/.claude` on the dev box
  never share a timeline. A session carried to the other machine and resumed
  there is followed there: each record keeps the profile it was written in,
  so its `/login` on one machine never moves the other machine's sessions.
- **Incremental.** Each side remembers how far into each of the other's tables
  it has read. The first sync copies everything - about half a minute for half
  a million calls - and after that only what is new. A machine that was asleep
  or offline catches up when it reconnects.
- **The tracker must be running on both.** `sync serve` hands the connection to
  it; if it is not running, `sync add` says so.
- **Your sessions on every machine, from one.** A dashboard using your own key
  on one machine, such as Overlook's Sessions, lists the sessions running on the
  machines it syncs with beside its own, and can show, type into, press keys in,
  stop and start them (see "Your own key" below). The tracker on that machine
  does each of these there, asked over this connection: its own folders, its own
  Claude Code profile, its own tmux. A machine that isn't connected, or whose
  tracker is from before this, is left out of the list and named in a refusal
  until it is back or updated - `git pull` in its claude-tracker, then
  `claude-tracker service install` there. `slack off` on it stops only Slack.
- **Records are shared; driving is allowed machine by machine.** A machine newly
  synced with gets and sends records, and nothing else. Until you say
  `claude-tracker sync drive laptop on` *on the machine to be driven*, laptop can't
  start, list, read or type into sessions there, from a dashboard or from Slack,
  nor set its priorities, queue or lending, nor run its cleanups; only a session's
  claim on a task made there is answered. Once allowed it can do all of that, with
  permission prompts skipped if you ask for it from your dashboard: treat it as
  a login on that machine. What the environment of a session started from there is,
  and which tmux server it goes on, is never the other machine's to say. `sync drive
  laptop off` stops it at once. Machines that synced before this setting existed
  keep driving each other until you turn that off. A machine added again, or reached
  under a new address, starts without it.

`claude-tracker sync` shows each peer's state, whether it may drive this machine,
and the last error, if any;
`sync remove me@devbox` stops connecting (the history already copied stays);
`sync name laptop` changes what other machines call this one, which is its
hostname until you do. If ssh needs something unusual to find the command on
the other machine, pass it: `sync add me@devbox --command "node ~/claude-tracker/bin/cli.js sync serve"`.

### When an account is free again

Every account says whether it can take a request now, and if not, when it can:
`out until 21:40` in the terminal, a pill on the card in the browser. An account
is out while any window is full - refused by the API, or read or carried to 100% -
and free again when the last of those resets. A window whose time is up reads
empty: the next request opens a fresh one. A reading Claude Code reported is
`exact`; once calls made since are added to it, it is `≈ carried`. Out until a
time marked `≈` rests on such an estimate.

The account a reading belongs to is worked out, since a status line does not say
whose numbers it shows. Two things matter most. A session repeats the email it
started with on later turns, even after a `/login` elsewhere has moved it, so only
a change in a session's own records counts as news. And a status line reads both
of its account's windows at once, so weekly windows are settled first and each
five-hour reading goes with the weekly window read alongside it - two accounts
whose five-hour windows reset at the same moment stay two accounts.

### Failing over

When the account a profile is signed into runs low, the tracker signs that
profile into another account with room - exactly what a `/login` in one of its
sessions does - and every session running in it carries on as that account,
mid-task, within about 30 seconds:

```sh
claude-tracker pool add me@example.com    # once per account, per machine: a browser login
claude-tracker failover on                # switch at 90% (--at to change)
```

Signing in takes a browser, so it is done once per account, ahead of time:
`pool add` signs the account into a spare, `~/.claude-pool-<name>`, which holds
its sign-in while it is not in use. When a profile's account crosses the
threshold, the tracker service - the one thing on the machine that switches, never
the sessions - moves the sign-in of the spare account with the most room into the
profile, and the outgoing account's into a spare of its own. Then it leaves the
profile ten minutes to settle. Nothing switches when the account frees up within
15 minutes (`--wait`).

A sign-in is moved, never copied: each token refresh retires the token before it,
so one left in two places would go stale in one of them. The switch takes Claude
Code's own lock on its credentials, writes in an order that can never lose one,
and touches only the account's tokens and details - an MCP server's own tokens
stay with the profile. On macOS the sign-ins are Keychain items, as Claude Code
keeps them; elsewhere, files in each profile. They never leave the machine: each
machine switches with its own spares.

The plan is always on show, switched on or not: in the terminal under `USE NOW`,
in the browser as a Failover panel, and with `claude-tracker failover` - each
profile with sessions running, the account it is on, how full, and what it would
switch to, on every synced machine. `claude-tracker failover switch` switches now;
`claude-tracker pool` lists what is signed in where.

How full a profile's account is comes from the profile's own sessions - their
status-line readings and refusals since it was signed in - so it cannot be
mistaken for another account whose windows reset at the same time. If the new
account turns out to be out, or fills before the next check, it switches again
within a minute; an account it ran out on is not switched back to until it
resets. If a spare fails to switch to, the next in line is tried at once.

When no spare has 15% left, stopping at the threshold would only strand what
is left, so each account runs to 98% - just short of being refused - and then
on to whichever has the most left, until none has any.

Room counts for more on a bigger plan: 50% left on a Max 20x outlasts 100% on a
Pro or Team seat, so small plans are a last resort. When a profile is down to
its last spare with room, or has none, the dashboards say so and the service
sends a notification: sign another account up, then `claude-tracker pool add
<email>`. A spare whose sign-in was lost (a `/login` over a switched profile
does that) is listed with the command that puts it back.

A sign-in does not last: its refresh token runs out some weeks after the
browser login, however often it is used, and every session on it is then
logged out ("Login expired"). So failover never switches to a spare that has
run out, or has under two hours left, and moves a profile off its own sign-in
an hour before it runs out - or at once, if Claude Code has already logged it
out. Three days ahead, the dashboards name each spare running out, and a day
ahead the service sends a notification, with the `pool add` for each:
adding an account again signs it in afresh, in the same spare.

So add accounts with year-long tokens instead: `claude-tracker pool add
<email> --long` runs `claude setup-token`, takes the token you paste, checks
Claude runs on it, and keeps it as the account's spare. A token is never
refreshed, so it is not used up by being in two places: another machine takes
every token this one has with

```sh
ssh <this machine> "bash -lc 'claude-tracker pool tokens'" | claude-tracker pool import
```

One login per account a year, for every machine. A token can only run Claude:
while a profile is on one, claude.ai's connectors, Remote Control and Claude in
Chrome are not there (Claude Code says so). `pool tokens` prints secrets: pipe
it, never paste it.

It picks the spare with the most room, unless you pick: `claude-tracker failover
prefer <email>` sends it to that account while it has room (`prefer auto` hands
the choice back). In the terminal dashboard the same settings are keys: `f`
turns failover on or off, `t` steps through the accounts it can switch to, `+`
and `-` move the threshold by 5 points, and `s` pressed twice switches now.
Settings are per machine.

### Going on with another provider

Failover moves between accounts of one provider. When every one of them is out,
a session waits for the first to reset. It can instead go on with another
provider's agent, if you say so, for everything or for one project:

```sh
claude-tracker fallback ask --to <provider> --model <model>             # ask me first
claude-tracker fallback auto my-app --to <provider> --model <model> --effort high --wait 120
claude-tracker fallback off my-app                # this project waits, whatever the rest do
claude-tracker fallback unset my-app              # what is set for the rest holds here again
claude-tracker fallback                           # what is set, and what has moved
```

- **Off**, until you set it: nothing changes, and it waits.
- **Ask**: one message in Slack with two buttons. No answer means it waits. With
  no Slack, a notification says which command answers it.
- **Auto**: it goes on by itself, and you are told.

A project's own setting wins. It moves only when all of this holds:

- its last turn stopped on the usage limit, and it has stood idle since;
- every account it could switch to is out too, whether or not failover is on, for
  longer than `--wait` (60 minutes unless changed). For a provider that does not
  say when its limit resets, once it has already waited that long;
- the other provider is signed in and may do the work. One that may only read,
  as Codex may be ([when it may write](#when-codex-may-write)), is refused when
  you set it, and looked at again for the folder before anything is stopped;
- you are not at it: nothing is typed in its input box, and no terminal showing
  it was used in the last five minutes;
- it runs in a tmux pane the tracker can type into.

The first session is told to exit, and seen to have ended, before the next is
started in the same folder. The next is told what was asked, how far it got, the
state of git, and its task on the board, which the tracker puts together from the
transcript with what looks like a key taken out. If the first does not end,
nothing else is started. If the next does not start, you are told, with the
command that goes on with the first; `fallback move <id>` tries it again. Work
moves once: one that took over and runs out too waits. Nothing moves back by
itself, and new work starts where it is asked to.

A session on a profile given to the director counts only the director's own
accounts, never yours, and goes on as the director's.

Not built: switching between several accounts of a provider other than Claude,
which counts as having the one it runs on; and trying the other provider before
Claude's own spare accounts.

For a dashboard, on the director's API (below):

| | |
|---|---|
| `GET /api/director/fallback` | `{ settings: { overall, projects }, moves, machine }`: the latest 100, each with its `status` (`asked`, `waits`, `stopping`, `starting`, `moved`, `failed`, `over`), `why`, `from` and `to` |
| `POST /api/director/fallback` | `{ project?, mode, provider, model, effort?, waitMin? }`, with your key only. `mode`: `off`, `ask`, `auto`, or `null` to take a project's own away |
| `POST /api/director/fallback/<id>` | `{ move: true }` or `{ move: false }`: your answer, with your key only. `true` also tries a failed one again |

Each change of a move is a `fallback` event on its first session. That session's
`exited` event, which comes after the one that says `stopping`, has the move's id
as `detail.moving`, also when the tracker was restarted in between: its work is
going on, so don't start it again.
`test/fixtures/fallback-api.json` holds examples, recorded from a real run.
Settings are per machine, in `~/.claude/tracker/fallback.json`.

### Driving sessions from Slack

Every Claude Code session running in a tmux pane - on this machine and on the
machines it syncs with - gets a thread in one Slack channel. You can read it,
answer it and drive it from your phone, as if you were at its keyboard.

The newest message in the channel is always an **overview** of every session.
What needs you comes first, then what is working, then what is idle, each a link to its
thread, with each other machine's sessions under its name. It changes in place as
sessions do. When something else is posted in the channel, the overview moves back to
the bottom, so opening the channel always shows it.

The thread's first message shows the session: its tmux session and title, its folder,
account, context and machine, and whether it is idle, working or waiting on you.
While it works, that message shows what it last said and is doing now. It changes in
place, and Slack never notifies anyone of an edit.

Below it, each turn ends in **one message**. A grey line says what it did: `worked 4m
· ran 12 commands, the last npm test · edited 3 files`, the prompt when it was typed
at the terminal, and its shorter remarks along the way. Then comes Claude's answer.
So a thread you follow pings your phone once a turn, not once a paragraph. A long
write-up from the middle of a turn is posted when it is written, rather than held
back. A long turn you asked for from Slack mentions you when it ends.

- **A reply is typed into the session** and sent, exactly as at its keyboard. A
  message sent while Claude works is queued, as typing it in would queue it.
  `!cmd` runs a shell command there, as it does in Claude Code.
- **`;compact`, `;model opus`, `;clear`** run Claude Code's slash commands. Slack
  keeps a leading `/` for its own commands.
- **More…** on a thread's first message is a menu with *Compact the conversation*,
  *Switch model…*, *Change permission mode*, *Show context use*, and
  *Mute this thread*. *Start over* asks first, and only you see the question.
  Beside it, *Screen* shows the terminal and *Esc* interrupts.
- **`;esc`** interrupts. **`;screen`** shows the terminal. **`;keys 2`**,
  **`;keys down enter`** and **`;keys shift-tab`** press keys.
- **When a session waits on you** - a permission prompt, a question, a dialog -
  the thread mentions you and shows the question itself. That means the dialog's title, what
  it is about, and the command in question as code, with a button for each
  choice. The rest of the screen is one tap away, under *Full screen*. A choice
  changes the alert in place, to `you chose 1. Yes`. What you write while it asks
  is held, not typed, since typing it would answer the prompt. The prompt is shown
  again with `;1` `;2` … to choose and `;esc` to say no. What was held goes in once
  it is answered, and `;drop` throws it away.
- **A reaction on each message you write says where it has got to:** ✋ held for a
  prompt, ⏳ typed, 👀 Claude has read it, ✅ answered, 🛑 interrupted. A message
  sent through an app, such as the Claude connector, is read as written, without
  the app's footer, and the turn it starts says `asked via` that app.
- **Files you attach** are saved on the session's machine, and their paths are
  added to the message, so Claude can open them.
- **In the channel itself** (or a DM with the app): `list` shows every session
  with a link to its thread. `new <folder> [what to do]` starts Claude there in
  a new tmux session, and `new Mac:~/Projects/app …` starts it on another machine.
  `usage` shows how full each account is. `pause` and `resume` stop and restart
  the conversations, while prompts that need you still come through.
- **`;mute`** in a busy session's thread stops showing its conversation, and only
  prompts that need you come through. `;unmute` turns it back on.
- The tracker's own alerts land in the channel too: a limit nearly hit, a failover
  switch, and "add another account".

A thread lasts as long as its conversation. A session restored after a reboot,
by `claude --resume`, carries on in its thread. A `/clear` starts a new
conversation in the same thread.

Setting it up takes a few minutes, once:

```sh
claude-tracker slack setup
```

It gives you a link that creates the Slack app with everything it needs already
filled in, including Socket Mode. You install the app to your workspace and paste
its two tokens. Then you post a pairing code in the channel you want, after inviting
the app there. A private channel is best. Whoever posts the code is the only person
the app listens to, and that channel is where the threads go. Set it up on one machine,
the one that is always on. Synced machines' sessions come through it over the sync
connection, and their trackers follow and type into them.

How it works, and what keeps it safe:

- **Socket Mode.** The tracker opens a connection out to Slack, and events come
  back down it. Nothing new listens on the network, so no public address or
  tunnel is needed.
- **Keys go into the pane, nowhere else.** Claude Code records each running
  process's tmux pane and whether it waits on you (`~/.claude/sessions/`), so
  the tracker knows where to type and when a prompt is open, without hooks.
  It types only into a pane where the Claude process it expects is running in
  the foreground, and it checks that just before each message. If Claude has
  exited, the pane is a shell, and anything typed there would run as a command.
  Ctrl-C is never sent, because twice closes Claude Code. Leftover text in the
  input box, such as a prompt an interrupt put back, is cleared with keys that
  can neither interrupt nor exit, and the thread says what was cleared.
- **What it says comes from the transcript**, read as it is written, from where
  it left off after a restart. Messages typed from Slack are not echoed back.
  Another session's messages, subagents' turns and injected context are left out.
- **Only what fits** is checked: a session not in tmux shows in Slack read-only,
  and says why.

`claude-tracker slack` shows how it is going, and both dashboards show it
too. When something is wrong, they say what fixes it. `slack pair` moves it to
another channel. `slack off` and `slack on` turn it off and back on, and `slack remove`
forgets the tokens. On a machine without Slack set up, `slack off` stops a synced
machine's Slack from following or driving its sessions, whatever `sync drive` says;
your dashboards there still can (`sync drive <machine> off` stops both).

### Driving sessions from a local service

A program on the same machine, such as an orchestrator, can start, read and
drive sessions through `/api/director/` on the tracker's own server. Here it is
called the director. Everything it does shows in Slack, and you can stop it
from there.

- **A key.** The tracker makes it on its first start, in
  `~/.claude/tracker/director.key`, readable only by you. Every request sends it
  as `Authorization: Bearer <key>`. A request with an `Origin` header is refused,
  so no web page can call the API, and the server answers only on `127.0.0.1`.
- **Sessions:**
  - `GET /sessions` lists every session in tmux on this machine (the owner's
    key below sees the others too), with its state,
    any open prompt and its choices, context use, account, owner, `provider` and
    Slack thread. It also says whether the director is paused.
  - `GET /providers` lists the agents that can be started here: `id`, `label`,
    whether its program is `installed`, its `models` (`id` and `label`), its
    `efforts`, and what it `can` do. Claude Code's come from `claude --help`,
    read again when it updates. That names only a few of its models, so
    `modelsComplete` is false and any model name may be given. A model has
    `efforts` of its own where they differ by model. `signedIn` is false until
    someone signs in to it on this machine (null: it does not say), and `steps`
    is what is left to do, `{ what, run, why }`, `run` the command for it: until
    it is signed in a start is refused with them. `readOnly`, when not null, says
    why one started here may only read: don't offer it work that writes. It is
    found out anew each time, and again for the folder when one is started.
    A start that names no provider goes to the only one signed in that can
    write; with several it is refused, naming them.
  - `POST /sessions` `{ cwd, prompt?, provider?, model?, effort?, name?, account?, writes? }`
    starts one in a new tmux session, as `new` does in Slack. A model or effort
    left out is not mentioned to it, so its own default holds; an effort it
    lacks is refused with those it has. `writes: true` is for work that has to
    write: where the agent may only read, the start is refused (409) with the
    reason, not begun. The answer's `writes` says whether it may. In a session already running, `/command`
    with `model` changes the model. If Claude stops on a question
    before it starts, such as a folder to trust, or ends before it starts, the
    session is closed and the request refused, saying why. One not up within
    30 s comes back pending: its id arrives with a `started` event, or a
    `launch_failed` event says why it never came up. Once it asks something,
    ends, or is still not up after 10 minutes, it is closed.
    With a `ref`, your own name for the work, asking again gives back the
    session already started for it, with its `state` and `again: true`: also
    while it is starting, after a restart, and once it has `ended`. A new
    attempt needs a new `ref`; a start that failed before Claude was up does
    not. The owner's refs and the director's are apart, and are kept 30 days.
  - `POST /sessions/:id/type`, `/keys` (`{ keys: ["2"] }` or `{ choice: 2 }`),
    `/command` (`compact`, `clear`, or `model` with an `arg`) and `/stop`. Stop
    types `/exit` and never sends Ctrl-C.
  - A session the director started has its tmux session closed once Claude
    has exited, however it ended, unless someone has it open. If it ended
    without the director stopping it, its last lines go in its `exited` event
    and its Slack thread.
  - `GET /sessions/:id/screen` returns the terminal as `text`, with any choices
    on it. `?ansi=1` adds `ansi`: the screen as drawn, colours and every row
    kept, for a console to render.
  - `GET /sessions/:id/turns?after=n` returns its turns, numbered from the start
    of its transcript: what was asked, what it did and what it answered. A turn
    that Claude Code ended with an error of its own, such as a usage limit or an
    expired sign-in, carries `error: { kind, resetsAt? }`, and so does its
    `turn_done` event.
- **Events.** `GET /events?after=<seq>&wait=<seconds>` is a long poll. It covers:
  a session started, a start that never came up, a turn done, a prompt waiting,
  idle, context at 70% and again at 85% of the way to auto-compact, exited,
  handed over or taken back, board messages shown to one, your messages and choices, and the director paused
  or resumed. Numbers survive
  a restart, and events are kept for a week.
- **Only its own sessions.** It may write only to a session it started, or one
  you handed it with `;director` in that session's thread. `;mine` takes the
  session back.
  - Everything it types or presses is posted in that thread as the director's.
  - It is held for an open prompt, as your replies are.
  - It needs Slack: with no Slack set up here, the director does nothing.
- **You can stop it.** `director pause` in the channel refuses everything it
  tries until `director resume`. Handing it a session and resuming it take a post
  of your own. A post made through an app, such as the Claude connector, can do
  neither.
- **Its own subscription.** `~/.claude/tracker/director.json` can name
  accounts for it: `{ "accounts": { "<name>": { "env": "<file>", "profile":
  "~/.claude-<name>" } } }`. Once any are named, every session it starts names
  one of them.
  - Claude runs in that account's own Claude Code profile, signed in by the
    `CLAUDE_CODE_OAUTH_TOKEN` in the env file. Only that variable is passed on,
    in a file the shell reads and deletes; it is never typed or shown.
  - Failover never touches that profile.
  - A start is refused, saying what to do, until the token is there and the
    profile has been run once (`CLAUDE_CONFIG_DIR=<profile> claude`, to pick a
    theme).
  - Whether a folder is trusted there is Claude Code's call, made as it starts.
    A start that stops to ask is refused, saying to answer it once in that
    profile. Trusting a git repo trusts its worktrees too; trusting a folder
    above a repo does not (Claude Code 2.1.337).
- **A Director thread** in the channel carries its brief, and the decisions it
  needs from you with a button for each choice. A tap, a `;1` reply or a message
  there goes back to it as an event.

#### Your own key, for a dashboard that acts for you

The tracker also makes `~/.claude/tracker/owner.key`, readable only by you. It is
for a service on this machine that carries out what *you* do in a dashboard you
sign in to, such as Overlook's Sessions, which reaches this machine through the
director's service. Never give it to the director itself. A request with it:

- lists **every** session here with a terminal, not only those in tmux. One
  outside tmux (Claude run straight in Terminal or iTerm, say) comes with
  `tmux: null` and `controllable: false`: its state, context and turns can be
  followed, but nothing reaches its keyboard, so `/input`, `/type`, `/keys`,
  `/command`, `/stop` and `/hand` are refused with a 409 that says so. With no
  terminal to read, its `/screen` is its last two turns as Claude Code's
  terminal shows them (each prompt, the tools it used, what it said, wrapped at
  80 columns, the newest at the foot), with `from: "transcript"`, no choices
  and `ansi: null`. On a synced machine this machine makes it from the turns
  the tracker there answers for. The director's key still sees only the
  sessions in tmux;
- says where each session's pane is, for a terminal of your own: `socket`, the
  tmux server's socket (null for tmux's default one), and `pane`, the pane's
  id (`%143`). Both are null for a session outside tmux and for one on a
  synced machine, whose pane is in that machine's tmux, not this one's. The
  director's key is never told;
- may type into, press keys in, run a command in and stop **any** session here
  in tmux, not only the director's. `director pause` doesn't hold it, and it needs no
  Slack. With Slack set up, what it does shows in the session's thread as
  *you, in Overlook*, and is held for an open prompt as your replies are;
- starts a session as `new <folder>` does from Slack: in your own profile, yours,
  its first message typed once it is up. `POST /sessions` takes
  `skipPermissions: true` for `--dangerously-skip-permissions`. If Claude asks
  something first, such as trusting a new folder, the start answers with `asks`
  and the session's tmux `pane`, and is left for you to answer:
  `GET /launches/:pane` says how it is getting on, and
  `POST /launches/:pane/keys` `{ choice: n }` answers;
- hands a session to the director or takes it back:
  `POST /sessions/:id/hand` `{ to: "director" | "owner" }`, as `;director` and
  `;mine` do in its thread;
- types at a session's keyboard: `POST /sessions/:id/input`
  `{ seq: [{ text: "abc" }, { keys: ["bspace", "enter"] }] }`. Text goes in as
  it is, printable characters only, and keys by name, never Ctrl-C: at most 50
  items and 4,000 characters, in order, with no wait between them. It answers
  `{ ok: true }` at once. Nothing is posted to Slack or held for an open prompt,
  just as at the keyboard; what it submits shows in the thread as typed at the
  terminal. A session it can't type into is refused;
- reaches the machines this one syncs with (see "Syncing machines"):
  - `GET /sessions` also lists their sessions, and every session says where it
    runs: `machine: { id, name, here }`. Another machine's is always yours
    (`owner: "owner"`), with its thread when that thread is in the Slack here,
    and its `cwd` is the folder as it is there (`/Users/…` on a Mac);
    `machines` lists every machine, as `GET /machines` does;
  - `GET /machines` lists this machine and every one it syncs with:
    `{ machines: [{ id, name, here, online, sessions, shares }] }`. `online`
    says whether it is connected now (this one always is); `sessions` how many
    it runs, or null when that can't be known (it isn't connected, its tracker
    is too old, or it didn't answer in time); `shares` is false for one
    connected with a tracker too old to share its sessions, which an update
    there fixes. The director's key is refused (403);
  - a session there is read (`/screen`, `/turns`) and driven (`/input`,
    `/type`, `/keys`, `/command`, `/stop`) by its id, as one here is. With Slack
    here, what you type, press or run goes through its thread, as a reply there
    would; without, the tracker there does it as your key does here. It can't be
    handed to the director here (409);
  - `POST /sessions` with `machine` (a synced machine's name or id) starts the
    session there, from that machine's own profile and folders. The answer is as
    here, plus `machine`, and its `pane` names the machine:
    `/launches/:pane` answers for it as for one here. A tracker there too old to
    be told a `provider` or an `effort` is not asked: 409;
  - one that isn't connected, or whose tracker is too old, is refused with a
    409 naming it, and its sessions aren't listed until it is back;
  - `POST /prompts` `{ machine, cursor?, since? }` reads what you typed to
    Claude Code there, for the service that understands what you are after
    (Overlook's director reads this machine's own transcripts itself). The
    machine there reads its transcripts from `cursor` (each transcript's
    offset, as the last answer gave it; empty to start) and answers
    `{ lines, cursor, behind, home, machine }`: each line one your prompt or a
    session's title could be on, cut to the fields that say what it is, so
    nothing Claude said, no tool output and no pasted image travels. A
    transcript first seen that last changed before `since` (ms) is skipped.
    One answer reads at most 256 MB and stops past 1 MB of lines; `behind`
    says how many bytes are left. Without `machine`, this machine's. The
    director's key is refused (403);
- reads the outcome log: `GET /outcomes?after=&limit=` (see "The outcome log").
  The director's key is refused (403);
- sets a project's priority, and which waiting job runs next, as the Machine
  panel's buttons do: `POST /priority` `{ project, tier, machine? }` (high,
  normal, low or paused) and `POST /run-next` `{ pid, machine? }`,
  and `POST /lending` `{ machine?, on?, cores?, memGb?, powerOnly?, sends? }`, what a
  machine lends the owner's others (claude-core's `spill`). `heavy`
  records either as *you, in Overlook*. The answer is that machine's panel, as
  `GET /api/machine?on=<id>` gives it, with the change in it. With `machine`
  (a synced machine's name or id), the tracker there sets it with that
  machine's `heavy`; one that isn't connected is refused with a 409, and one
  whose tracker is older records it as this tracker's. The director's key is
  refused (403);
- can't read the director's events or post in its thread.

A client on this machine can have the tracker show who it is before it sends a key,
so none goes to a program that took the port while the tracker was down. Where
`~/.claude/tracker/server.json` has `"proof": 1`, ask `GET /api/proof?nonce=<64 hex
digits, new each time>`: the answer's `proof` has to be the HMAC-SHA256, in hex, of
`claude-tracker proof\n<port>\n<nonce>\n` with that file's `token` as the key.
The commands here do; a client that doesn't is answered as before.

### Linking this machine to Overlook

[Overlook](https://overlook.technology) is a dashboard for the work your agents
do. Linked to it, the sessions on this machine show there, and you can start,
answer and stop them from your browser or phone. **It is off until you link it:
before that nothing is sent, and nothing of it runs.**

In Overlook, **Settings → Machines → Connect a machine** makes a key in that
browser and shows a line to run here, with the key's id in it:

```sh
curl -fsSL https://overlook.technology/connect | sh -s -- <key id>
```

That is [`connect.sh`](connect.sh). Where claude-tracker is installed already it
changes nothing and runs `claude-tracker link <key id>`, which you can also type
yourself. Where it isn't, it says what it will do and asks once; then it clones
this repository into `~/claude-tracker`, puts the command in `~/.local/bin`, starts
the login service, and goes on to `link`. It needs git, tmux and Node.js 22.13 or
newer, and systemd user services on Linux. If one is missing it says what to run for
it and stops, with nothing changed. It uses no sudo, and ends by saying how to have
it update itself, which it doesn't by default, and how to remove all of it. If it fails half way it says what is there and how to undo it, and
the same line run again goes on from there.

`link` does the rest.

It shows a code. Press Connect in Overlook if the page shows the same one. This
machine then checks that the browser in your line is the one that signed, shows
whose workspace it is and who approved, and asks you. Only a yes at the terminal
links it. The command refuses to run in an agent's session, so that none says yes
for you by mistake; it is no wall against one set on it, which runs as you do.

**What leaves this machine** is up to you, and is filtered here before it is sent:

| `--level` | What is sent |
|---|---|
| `state` | which sessions run, whether each works, waits or is idle, its folder's name, how full its context is, and its cost. Also this machine's name, the tracker's version and which browsers it obeys |
| `conversation` (unless you say otherwise) | also each session's name, title, folder, times and the question it waits on; the latest turns of one somebody has open; the providers here; fallback and board settings; the board and the outcome log; the names of your project folders. While somebody has Overlook's Machine page open, also what uses this machine's cores, memory and GPU, and how full each account signed in here is, as "Account 1" and "Account 2" |
| `screen` | the same as `conversation` for now: live terminals are not built yet |

It goes over HTTPS, and Overlook can read it. Sign-ins, account names, your keys
and the sessions of machines this one syncs with are never sent. At `state`, a
command that fails says only that it failed.

**What Overlook can and can't do.** Overlook passes on what a browser asks for,
and can't ask by itself. Each command is signed by a key that never leaves its
browser, and this machine checks it against its own list: the browser in your
line, those you let in here, and those a browser you gave that right let in. A
command that is changed, late, sent twice or meant for another machine is
refused. What is asked goes through the same checks as
[your own key](#your-own-key-for-a-dashboard-that-acts-for-you): a provider set
not to write still can't. By its own word Overlook can only drop a browser from
the list, end the link, and have git look up here which deploy has a commit. It
also serves the page those browsers sign with, so somebody able to change that
page could misuse one that is open.

A browser you trust can type into your sessions, and a session can run anything
you can. Link only to a workspace of your own.

```sh
claude-tracker link --status             # all of this, as it stands now, and who asked for what last
claude-tracker link --level state        # let less leave
claude-tracker link --allow <key id>     # let another browser in: compare its twelve letters first
claude-tracker link --remove <letters>   # stop obeying one
claude-tracker unlink                    # stop it all, whether or not Overlook can be reached
```

After `unlink` nothing is sent and nobody is obeyed; your sessions go on. Overlook
drops what this machine told it, except the board and the outcome log, which are
its history. If it couldn't be reached, press Disconnect there too. `--to
https://overlook.example.com` links to an Overlook you run yourself. What is kept
is in `~/.claude/tracker/link/`, readable only by you: who asked for what is in
`asked.log`, without what was typed.

### The board: sessions sharing work

A project's sessions can keep one board: tasks and who has each, the commands
run and what they printed, what was decided, and messages. It is **off for
every project** until you turn it on:

```sh
claude-tracker board on my-app               # on each machine; `off` stops it and keeps what is there
claude-tracker board on my-app --may-message "my-app/* > *, my-lib/lead > *"   # who may message its sessions
claude-tracker board claude                  # start Claude in this folder with its board; what follows goes to `claude`
claude-tracker board my-app                  # its open tasks, and messages not read yet
```

Nothing is put in the project or in your settings. A Claude Code session has the
board from its start: the tracker adds `--mcp-config` (the board's tools) and
`--settings` (the hook that shows messages) to the command line of each one it
starts there, and `board claude` does the same for one you start by hand. The two
files are in the tracker's data folder, and add to the tools and hooks you and the
project have. So **turning a board on reaches only sessions started afterwards**;
one already running has it once you leave it and go on with
`claude-tracker board claude --continue`. The board's own tools are used there
without asking; any other asks as it would. A git worktree counts as its project.
With the board off, both start Claude as ever. `GET /providers` says which
providers can take it (`can.board`).

- **A task has one holder.** `claim` is settled on the machine the task was made
  on, so of any number that claim it at once, one has it. That machine has to be
  connected to claim, hand off or end it; results, decisions and messages are
  kept wherever they are written and sync later. A session that ended still
  has its task until another claims it with `takeover`.
- **A planner's task** (added with the director's key or yours, and a `ref`) is
  given out by those keys alone: `claim` names the session it is for, and
  replaces one that has it, even while that one runs. No session claims one.
  Only those keys may end it with no one on it.
- **A message is information, never permission.** Every one is shown with who
  sent it and that note. One another machine sent as yours says so ("the owner, as
  devbox says"): this machine has only that tracker's word for it. The API gives
  such an entry `by.via`, the machine it came from. It waits until its session is next at work, and one
  to a session that ended goes to the next of its name. A message on a task goes
  to whoever has it. By default only a project's own sessions may message each
  other. Nothing wakes an idle session: `board my-app` lists what is unread.
- **A handoff** carries the request, the commit, the commands with what they
  printed, what was ruled out, and open questions. When the attempt failed, its
  diagnosis is marked unverified.
- `claude-tracker board run <task> -- npm test` runs a command and records its
  own output (`ran: true`); a result an agent reports is its word (`ran: false`).
  What looks like a key is taken out before anything is kept.

It is kept in the tracker's database, each entry written once and synced to
your other machines. It plans nothing and starts nothing. A service that does
(Overlook's director) uses the same board, with its key or yours:

| | |
|---|---|
| `GET /api/director/board?after=&limit=` | `{ machine, entries, next }`: every entry since a cursor, at most 500; ask next with `next` |
| `POST /api/director/board/<tool>` | what a session's tools do: `tasks`, `task`, `add`, `claim`, `result`, `decide`, `say`, `handoff`, `finish`, `people`. Name the `project`. `claim` takes the `session` it is for; `say` answers the entry with `sent`, `queued` and `held`, as `/type` does: `queued` until it is shown |
| `POST /api/director/board/inbox` | `{ unread: { sessions, tasks } }`: messages not yet shown, by session (`owner` says whose it is, `running` whether it still is), and those on a task no one has. Also in what `tasks` answers |
| `GET /api/director/board/settings` | the projects that are on, and who may message whom in each |
| `POST /api/director/board/settings` | `{ project, on, mayMessage? }`, with your key only |

`ref` on a task or message is the service's own name for it: sent again, it
gives back the one already there. A message being shown to a session is a
`board_read` event. `test/fixtures/board-api.json` holds an example of every
request and answer, recorded from a real run. Sessions use a third key,
`~/.claude/tracker/board.key`, which opens the board and nothing else. Every
program you run can read these keys, so they keep honest sessions apart, not
hostile ones.

### The outcome log

For each thing asked of a coding agent on this machine: who worked on it, with
which provider and model, what was committed for it and when that landed.
Overlook reads it to judge what helps by the time it takes, with
`GET /api/director/outcomes?after=&limit=` and the owner's key:
`{ machine, outcomes, next }`, `machine` being its id, the oldest change first, at most `limit` (200, up
to 500). Ask again with `after=<next>`. `next` is always a string, to be kept as
it is; an empty `outcomes` means there is nothing more yet. An outcome that
changes comes again with the same `id` and a higher `rev`: keep the highest.

It covers the last 14 days, read from the transcripts and git by a low-priority
process of its own, every 5 minutes, into `outcomes.db` in the tracker's folder.
What isn't known is null, never a guess:

| Field | What it is, and what it can't know |
|---|---|
| `id`, `machine` | the tracker's id, and that id before the ask's own, so no two machines share one |
| `askRef`, `title` | the prompt's id, and the first 80 characters of its first line, without long tokens. No other prompt text is given |
| `askedAt`, `askedBy` | when it was typed, and by whom: `owner`, `director` in a session it started, null in one handed to it, where either may have. A prompt sent by another session or a program is not an ask, and its work counts to the last one. So does "keep going", and what is typed while Claude works |
| `repo`, `project`, `folder` | where it made most of its commits (one ask can commit in several), or where it was asked: `owner/name` of the origin, the project's name, the checkout's folder name. No paths |
| `roles` | each model that ran, from the index: its session, account, first and last call and cost at list prices. `role` is `lead` for the session asked and `subagent` for one under it, with its parent's `session`: whether that one built or reviewed isn't known. The newest 20. `effort` is null when it changed or wasn't recorded. Work running on past the next ask counts to that one |
| `commits` | made by the session's own commands: git has the commit, made while the command ran, and its message was in the command, its id was printed, or no one else was committing there. One made any other way (a script, a background command) is left out. A rebase's copies are one commit. The newest 100 |
| `checks` | the last 30 test, lint, type and build commands, by name. `ok` comes from how the command ended or the runner's own count, null when neither tells |
| `landedAt`, `landedSha` | when the last of its commits in `repo` first showed on the origin's default branch, null until one has, by this checkout's reflog: exact when pushed here, else when it was fetched. A squash merge isn't recognised. Landed is not live |
| `state` | `landed`, `partly-landed` (some still waiting, or dropped), `committed`, `open` (at work in the last half hour) or `ended` with no commit known |
| `fixes` | the outcomes whose commits it reverts, or names on a `Fixes: <sha>` line. A repair that says neither isn't known |
| `tries`, `review` | always null: a transcript doesn't tell a new attempt from more work, or a review's findings from other text |

An ask that changed no file and has no commit is a question, and isn't listed.
Other agents' sessions (Codex, Gemini and the rest) are one outcome each, with
`roles` and `state` only: their prompts and commits aren't read.

### Exporting accounts

`claude-tracker accounts export` writes every account to a spreadsheet in
Downloads (or the file you name): email, name, plan, organization, billing,
when it was created, subscribed and renews, where it is signed in, how much of
its windows is used and when it is free. Phone number and payment card columns
are left blank to fill in - Claude Code is never told either. Open it in Google
Sheets with File → Import → Upload. The terminal dashboard exports with `e`, and
the web dashboard has an Export link on its Accounts panel.

### What each session carries

Every turn re-sends the whole conversation, so the context a session carries is
what it costs per turn. At 600k tokens a turn re-reads eighteen times what a
fresh session does, even when nothing new happens. On a machine running a dozen
long sessions most spend goes to that: on the one this was measured on, main
threads spent a third of their turns above 600k, and those turns were over half
of their spend. Seeing it is what tells you a session is due a hand-off.

Each running session shows the context of its main thread's latest turn, with a
bar up to where Claude Code compacts (about 967k on 1M-context models), and what
re-reading it costs per turn. Beside it: how many of its subagents have worked in
the last 15 minutes, by name in the browser (one started without a name goes by
the job it was given), and how many of its turns this hour
re-wrote a lapsed cache (`↻`), and what that cost. Colour follows the context:
amber past 400k, orange past 600k, red past 800k.

It costs nothing to read: every call's tokens are already in the index.

Each machine works this out for its own sessions and sends it with them when it
syncs, so both dashboards show every session's detail. A machine on an older
tracker sends none; its calls are synced all the same, so its sessions' context
and re-written caches are worked out from them here, and only its subagents and
GPU waits are missing. Each tracker also sends which commit it runs, and a
machine on an older one is named at the top of both dashboards and in
`claude-tracker sync`, with whether it updates itself or what keeps it from it.

### Staying up to date

```sh
claude-tracker update          # is it on, and how did the last one go
claude-tracker update on|off   # on this machine
```

The login service can keep its own checkout up to date, and claude-core's where
that is installed. Every ten minutes, or sooner when a synced machine runs a
newer tracker, it fetches the origin's main branch and fast-forwards to it. It
is on by itself only where claude-core is installed; elsewhere, since it runs
new code unasked, only once you turn it on.

- **It leaves alone** a checkout with changes, untracked files or commits of
  its own, one not on main, a worktree, and one a Claude Code session is
  working in. One pushed from in the last two weeks, or with worktrees, is where
  the code is worked on, and moves only by hand.
- **A new tracker has to answer.** The version being replaced starts it through
  launchd or systemd and watches: if it has not answered for 20 seconds on end
  within some five minutes, the checkout goes back and the old version runs
  again. claude-core's `install.sh` is run and its guard has to refuse one
  command and allow another, or it goes back too.
- **A version that failed is not tried again;** the next one is.
- **With a release key, only what the owner signed is installed.** See
  *Releases* below. Until a version carries one, whatever is on main is.
- It waits for a cleanup, a write or a message being typed into a session to
  finish. An origin that cannot be reached is tried again later, and said after
  a day.

#### Releases

Whoever can push to the origin's main can otherwise run code on every machine
that updates itself. `release-keys.json` lists the ed25519 keys a version takes
(at most two) and the origins it takes them from; while `keys` is empty, nothing
here applies. Once the version a machine runs has one, that machine:

- goes only to a commit with a tag `release/<n>` signed by one of those keys, over
  the number and the commit, and never to a number it has had or an older commit;
- compares the whole address of the origin, not only the repository's name;
- says of anything newer on main that it is not in a signed release, in
  `claude-tracker update`, and on the dashboard when a release's signature is wrong.

This covers claude-tracker's own checkout, not claude-core's, which still follows
its main. `git pull` by hand checks no signature.

```sh
scripts/release keygen ~/.config/claude-tracker/release.pem   # once: asks a passphrase, prints the public half
scripts/release                                               # sign the commit here as the next release, and push its tag
```

*Starting:* put the public half in `keys`, and in `KEYS` at the top of `connect.sh`, commit, push. Every machine updates to
that commit as it always has, and from there takes only signed ones; the first is
`scripts/release` on that commit or a later one. *Changing keys:* release a version
with both, signed with the old one, then sign with the new one and drop the old
one. A machine that was off goes through that release on its way. The key is
refused inside the repository and never leaves the machine it is on. Keep a copy of it:
without it, each machine has to be moved by hand once.

A machine that loses power between the two can be left on a version that does
not start: `git reset --keep ORIG_HEAD` in its checkout takes it back. A change
to the login service itself still needs `claude-tracker service install`.

### Other coding agents: Codex, Gemini CLI and the rest

Plenty of people run another agent beside Claude Code. The tracker finds them
the same way it finds Claude's profiles, and needs nothing set up:

| Agent | Where it looks | What it reads |
|---|---|---|
| Codex | `~/.codex`, any `~/.codex-*`, `CODEX_HOME` | each session's rollout under `sessions/` and `archived_sessions/` |
| Gemini CLI | `~/.gemini`, `GEMINI_CLI_HOME` | each session's record under `tmp/<project>/chats/` |
| Qwen Code | `~/.qwen`, `QWEN_HOME`, `QWEN_RUNTIME_DIR` | each session under `projects/<folder>/chats/`, and its usage ledger under `usage/` |
| opencode | `~/.local/share/opencode`, `OPENCODE_DB` | its `opencode.db` |
| Copilot CLI | `~/.copilot`, `COPILOT_HOME` | its `session-store.db` |
| Goose | `~/.local/share/goose`, `GOOSE_PATH_ROOT` | its `sessions/sessions.db` |
| Kimi Code | `~/.kimi-code`, `KIMI_CODE_HOME` | each session's `wire.jsonl` under `sessions/` |

`XDG_DATA_HOME` moves opencode's and Goose's as it does theirs. Databases are
opened read-only.

For each one it shows:

- **Every call and what it would cost** at the list API prices of whoever
  makes the model (GPT at OpenAI's, Gemini at Google's, Qwen at Alibaba's, Kimi
  at Moonshot's, Claude at Anthropic's, whichever agent served it) - like
  Claude's figures, a common unit, not your bill. A call is counted once
  however often it is read: a fork's or a branch's copy of its parent's calls,
  and a call both in a session and in an agent's own ledger, are the same call.
- **Limits, exactly, where the agent reports them.** Codex hands its account's
  five-hour and weekly windows, as used percentages with their reset times, to
  every session along with every response; the tracker shows those bars as
  `exact`, says when an account is out and until when, and notifies at 80%,
  95% and full. No other agent writes its quota down, so their accounts show
  their use and not a bar.
- **Who is signed in**, where the agent says: Codex's ChatGPT account, email
  and plan (or which API key); Gemini CLI's Google account; Copilot CLI's GitHub
  user; how Qwen Code signs in. Calls are counted to the account signed into the
  home they ran under - for Codex, the account a session began under, once that
  account has been seen here. Several homes (`CODEX_HOME=~/.codex-work codex`)
  are several accounts, as with Claude. opencode, Goose and Kimi Code name no
  one, so their home stands for the account.
- **Which sessions are running**, in the same list as Claude's, marked with the
  agent's name: the account, the model, what the session carries into a turn
  against the model's window, and its last five minutes' spend. Their processes
  count as theirs in the This machine panel.

What each cannot tell, and so the tracker does not either:

- **Gemini CLI** keeps no record of the calls it makes for itself (choosing a
  model, compressing history), so its spend reads slightly low, and deletes
  sessions after 30 days.
- **Qwen Code** writes no cache writes down; they are priced as fresh input.
- **Codex** keeps its windows per limit family; a turn paused for your approval
  does not show as waiting. A sign-in kept in the system keyring leaves no
  `auth.json` to say who it is.
- **Copilot CLI** is closed source: its database is read as others who read
  real ones found it, and Copilot's own premium-request charge is not shown.
- **opencode** signs into many providers at once and names none of them.
- **Goose** before July 2026 kept only running totals: those sessions are not
  counted.

`claude-tracker agents` lists all of it; `claude-tracker label codex:… "work"`
names an account. Synced machines exchange it as they do Claude's - a machine on
a tracker from before this is sent none of it, so its own figures stay
Claude's alone.

#### Driving another agent's sessions

Following a session, typing into it, its screen, prompts, turns, Slack thread and
the director all go through one interface, a provider's `session`, written down
in `src/providers/index.js`. Claude Code has one (`src/providers/claude.js`), and
so has Codex (`src/providers/codex-session.js`). The other agents above have none
yet: they are counted and listed, not driven.

**Codex** (0.180 or later) has to be installed (`npm install -g @openai/codex`)
and signed in (`codex login`) on the machine it runs on; a start says so until it
is. One started from here only reads, in Codex's own read-only sandbox, unless
the start says it has to write (below). A start is refused where a rule saved in
its `rules/` lets a command out ("don't ask again" saves one), and an MCP server
you gave it still runs outside the sandbox. `skipPermissions` is always refused. One you
start yourself keeps your settings, and is followed and driven the same, its
approvals and all, if you start it with `codex --no-daemon`: with its shared
background server, that server holds the session and not the pane. On Linux its
sandbox needs `bwrap` allowed to make namespaces ([Codex's page on
it](https://developers.openai.com/codex/concepts/sandboxing)); without that
it runs no command at all, and `GET /providers` says so.

##### When Codex may write

With `writes: true`, or taking over from another provider, and only when all of
this is seen to hold, for that folder and those flags, at that start:

- claude-core's `codex-guard check` says its guard holds there. Without
  claude-core, a Codex started here only reads;
- its sandbox runs a command there, which can write in the folder and cannot in
  its `.git`, your home, Codex's own home, the guard or the tracker's data;
- no MCP server is on. Each runs outside both the sandbox and the guard. Codex's
  apps, plugins, browser and computer use are turned off for the session;
- no saved rule lets a command out of the sandbox;
- the project has no `.codex` folder of its own, there or above.

An error, no answer in 20 seconds or one not understood counts as no, and the
start is refused with every reason. Then it runs with `-s workspace-write`: it
can write in its folder and a temporary one of its own, not in `/tmp`, with no
network. It never has full access.

**It cannot commit by itself.** Codex keeps `.git` read-only, in a worktree the
repository's too, and that is left so. A commit has to create files in the same
folder as git's settings and hooks, and one file put there makes your next `git
status` run a command outside the sandbox. So a commit is a question. One you
started, or that took over from yours, asks you (`-a on-request`), in its thread
or your dashboard, and what you allow runs outside the sandbox, past the guard
first. Choosing "don't ask again" saves a rule, after which it only reads until
you take that out. One the director started has no person at it, so it never asks
(`-a never`): it leaves its work uncommitted, for whoever gave it out.

An agent that runs in a terminal joins by getting a `session`: which of its
sessions are running and in which tmux pane, how its transcript reads, what its
questions and input box look like, the keys that stop it, its command line, and
what to type for the commands it has. What it hasn't is not offered in Slack and
is refused by the API. With more than one agent signed in, a start says which:
`provider` in `POST /sessions`, or `new <provider> <folder>` in Slack. None is
taken for granted. `fakes/pal-provider.js` is a small whole one, for a made-up
agent, and `test/session-provider.test.js` drives it beside Claude Code;
`test/codex-e2e.test.js` drives the real Codex, where it is installed, with a
stand-in for its model. What a
dashboard needs to offer the choice is in `test/fixtures/providers-api.json`,
as `UPDATE_FIXTURES=1` records it.

None of it is mixed into Claude's numbers: an agent's call never counts toward
a Claude account's windows, ceiling, failover or totals.

### The shared GPU and CPU pool

On a machine where claude-core's `gpu` and `heavy` lease commands
share out the GPU and CPU among sessions, a job can wait a long time behind
someone else's render, and neither tool says whose session is waiting. The
tracker reads their state - `/tmp/box-gpu` and `/tmp/box-heavy`, or wherever
`BOX_GPU_DIR` and `BOX_HEAVY_DIR` point - and names every holder and waiter by
its Claude session and worktree, from the job's own environment: Claude Code
puts `CLAUDE_CODE_SESSION_ID` in every command it runs.

Both dashboards and `claude-tracker sessions` show who holds the GPU and for how
long, who waits behind it, oldest first, with one agent's batch of jobs as one
wait, and what the lease log says about the last hour: how long jobs waited in
all, the longest wait and the longest hold. The CPU pool says when its slots are
free but the load keeps jobs waiting. Each running session that has a job
waiting says so on its own row. A synced machine's pool shows on the other, as
it last reported it.

A Mac has no `/proc` to read an environment from, so there jobs are listed by
project. A machine without either tool shows neither.

### This machine: who has the cores, and who goes first

Seven sessions sharing one box each see only their own work. The **This machine**
panel shows all of it: cores busy, memory, the GPU and the job pool, a bar of
who has the cores right now, the last hour a column a minute, and every project
with what it uses. Open a project to see its sessions (with the processes doing
the work: `vitest`, not `node`), its jobs in the pool, its jobs waiting and the
reason each gives (`gives way to my-app, higher in the owner's priorities`,
`waits for the load: 41 threads want a CPU, gate 30`), and what it left running:
processes of a session that has ended, or of a job whose `heavy` was killed.
What belongs to no project (the desktop, the browser, this tracker, short-lived
processes) folds into one line. The sampler reads `/proc` and each job's cgroup
every 3 s, and costs about 50 ms of one core each time.

Each project has four choices, which set its priority on claude-core's `heavy`
pool for every session at once:

| | Starts its jobs | Share of the cores when they run out |
|---|---|---|
| **High** | before other projects' waiting jobs, and may borrow slots | 4× normal |
| **Normal** | first come, first served | 1× |
| **Low** | after higher projects that want a slot | 1/5 |
| **Paused** | nothing new | idle CPU only, for what already runs |

The share applies to jobs that are running already: each project's jobs run in a
systemd slice of their own, and the slice's `CPUWeight` changes the moment you
click. A long benchmark is never killed to make room, only slowed. Waiting jobs
take the new order within a poll (2 s). **Run next** on one waiting job starts it
before every other as soon as a slot is free. `heavy` holds the rule
(`~/.local/state/box/priority.json`); the dashboard, `claude-tracker priority`,
your own key (see *Your own key*) and `heavy --priority` all go through it, and
agents are kept from setting priorities by claude-core's command guard.

On a Mac the sampler reads `ps`, `vm_stat`, `sysctl` and `ioreg` instead. With
no cgroups there, a job is its `heavy` process and everything under it, and the
GPU shows how busy it is and how much of the shared memory it holds.

**Every synced machine.** Machines that sync (see *Syncing machines*) send each
other these panels every few seconds, and the disk survey whenever it runs again.
The panel's title has a switch with each machine's name: pick one to see its
cores and disks from here. A priority or **Run next** set for another machine
goes over the sync connection to the tracker running there, which sets it with
that machine's `heavy`, so the Mac's dashboard ranks the Linux box's projects and
the other way round. A machine that stops sending shows when it was last heard
from, and its buttons wait until it is back.

The dashboard's writes (priority, run next, rescan, cleanups, plan prices) only come from the dashboard
itself: a loopback `Host`, the same `Origin`, and a JSON body, so no other page
open in your browser can send one. Each also carries a token the tracker makes at
every start and gives only its own page, or your own key as a bearer token, so a
program that merely reaches the port cannot. One that reads the page can take the
token from it: this stops accidents and other users' blind requests, not a program
running as you, which could read your key too.

### Disk space

A few times a day, at idle disk priority, the tracker measures where the disks
went and whose it is: each project's checkout, worktrees, scratchpads, temp
folders and transcripts, the caches named for a project, the shared caches, and
Claude Code's own folder. **Not cleaned up** ranks what nothing uses any more:
scratchpads of sessions that ended days ago, worktrees no session has touched in
a week, idle temp folders. Under it are the commands that clean up safely:
`tmp-sweep`, `wt prune` per repository, and caches that only ever grow (Node's
compile cache, npm's, uv's). Each disk shows how much it grew in a day, and each
owner too, so a runaway cache stands out. `claude-tracker storage --rescan`
measures now.

Each cleanup has a **Clean up…** button. It shows what would go first (the
tool's own dry run, or the folder and its size), and deletes only when you then
press **Delete**. It runs at idle priority, says how much space it freed, and
measures the disks again so the list catches up. The tracker runs only a
cleanup the latest survey recommends, by its id, never a command it was sent.
On another machine's view the button runs it there, over the sync connection.

On a Mac the survey uses BSD `du` (or Homebrew's `gdu`) at background priority,
covers both `/tmp` and the per-user temp folder, counts `~/Library`'s caches,
logs and developer tools as caches, and never opens Desktop, Documents,
Downloads, Pictures, Movies, Music or the rest of `~/Library`, since macOS would
ask you in a dialog first.

A temp folder counts as a project's when its name starts with the project's
(`my-app-release-3`). Tools that use a short prefix instead (`ma-run-1`) can be
named in `~/.claude/tracker/temp-prefixes.json`: `{"ma": "my-app"}`.

### Cache re-written after a pause

Most of a turn's context is read from the prompt cache. The cache lapses after a
pause - by default 5 minutes for subagents and an hour for the main thread on a
subscription - and the turn after it writes the whole context again, at 12 to 20
times the price of reading it. A subagent waiting 9 minutes for the GPU with
500k of context pays that on its next turn.

Both dashboards and `claude-tracker models` show how much the last day and
week of such turns cost, as a share of all spend, for subagents and the main
thread apart, and how long each keeps its cache now. A turn counts when at least
half of a context of 50k or more was written rather than read; a fresh agent's
first turn is smaller than that. While subagents still write 5-minute caches and
it costs more than a twentieth of spend, the dashboards name the setting that
keeps them an hour, `"subagentPromptCacheTtl": "1h"` in `settings.json`; once
they write hour-long caches, the advice goes away and the figures show what
changed.

### Realtime

Both dashboards run off one watcher inside the tracker process:

- **Throttled, not debounced.** Transcript writes are coalesced for at most
  200ms, and no change is ever held longer than 800ms. (Waiting for a quiet gap
  starves: with many sessions running, one never comes.)
- **Only changed files are read.** The watcher passes the paths that changed, so
  a refresh reads just those instead of statting thousands of transcripts.
- **A `/login` shows within about 2 seconds**, even if the OS drops the file
  event — each profile's signed-in account is also polled every 2s.
- **Cheap reads.** Lifetime totals are cached and only recent calls re-summed;
  window reconstruction resumes where it left off. A dashboard update costs about
  20ms on a quarter-million-call index.
- Accounts and running sessions re-render on every push; the charts every 10s.
  The terminal header shows when its numbers were read.

Measured with 20 simulated sessions writing 40 calls a second on top of a copy of
a real 249,000-call index, every interactive session reporting through the status
line, and terminal and web dashboards running together:

| | median | p95 | max |
|---|---|---|---|
| Age of the numbers on screen, web | 0.72s | 1.28s | 1.76s |
| Age of the numbers on screen, terminal | 0.94s | 1.44s | 1.85s |

Halfway through, a `/login` is typed into one session; the other interactive
sessions record nothing, as real ones don't. The new account showed as billing
in 0.4s on both dashboards, and every running session had moved over in the live
list within 1.4s; the longest gap between pushes was 1.2s. Every call was checked
against the account that actually made it, with a background job kept on its
original account throughout - a call made in the second between the config
changing and its session noticing counts as either. `python3 bench/run_load.py`
reproduces this.

### What the dollar figures mean

They are **not your bill.** On a subscription you are not billed per token, and
these numbers are usually many times what you actually pay — that is the point of
the plan.

Different models draw down quota at very different rates, so usage is normalised
to a common unit before being summed: what the same tokens would cost at list API
prices. `$317` means "as much quota as $317 of pay-as-you-go API usage would
consume." It is the unit the rate-limit maths runs in, and it is what makes an
Opus call and a Haiku call comparable.

Two things dominate the total and surprise people: **cache reads**, which are
cheap per token but enormous in volume (a long agentic session re-reads its whole
context on every turn), and **subagent and workflow turns**, which are billed like
any other call.

The arithmetic is checked against Claude Code's own per-session cost accounting:
on single-run sessions the two agree to within about 4%. They diverge on sessions
that were resumed, because Claude Code's counter resets on resume and only covers
the final run — a 26-day session in this repo's own data reports 40 minutes of API
time against 13,406 calls. Where they disagree that way, the figure here is the
more complete one.

### Renewal dates

Claude records when each subscription started, but never when it next renews, so
the cycle is projected forward from the start date: same day of month, clamped to
the last day in shorter months. The dashboards show the next renewal, how far
through the period you are, and what you have used inside it.

This is an estimate and is labelled as one. It assumes a monthly cycle, so an
annual plan will read wrong, and it cannot see a plan that was cancelled, paused,
or switched. The renewal date is only as good as the subscription start date on
disk.

### What you pay, beside what it would cost

Every cost the tracker shows is the API price of the same calls: what they would
cost on the API, at each model's own rates (cache reads and writes, fast mode,
web searches, and Haiku 5.5's higher rate past 100K tokens of prompt). Beside it
goes what the subscriptions cost:

- **Daily usage** shows the range at API prices, what the plans cost over the
  same days, and how many times over the use repaid them. The dashed line on the
  chart is the plans' cost per day.
- **Each account** shows its use this billing period at API prices against its
  plan, and warns when it is on pace to be worth less than it costs by renewal.

Claude Code says which plan an account is on but not what you pay, so the list
price stands in: $200 a month for Max 20x, $100 for Max 5x, $20 for Pro. Click
the price on an account to set your own (another currency, tax, a discount, or 0
for a seat someone else pays for), or run `claude-tracker plan <account>
<dollars>`; `claude-tracker plan <account> list` goes back to the list price. An
organization's seat has no list price until you give it one. Prices you set are
kept on each machine in `~/.claude/tracker/plan-prices.json`.

### Why some accounts show a UUID instead of an email

Usually they don't: each profile's config and its backups name the account
signed into it, so most accounts resolve to an email on their own.

One case still leaves a UUID. An account only appears by name where its own
config still exists — if a profile was signed out and re-signed to a different
account, and its backups have since rotated away, the older account's name is
gone even though its transcripts remain. The same is true of an account used
only through a profile you have deleted.

Signing into that account again while the tracker is running names it
permanently. Or name it yourself:

```sh
claude-tracker accounts                       # shows the UUIDs
claude-tracker label a1b2c3d4 "work account"  # a prefix is enough
```

An account can also be missing entirely: accounts are discovered from local
traces, so one never used on this machine — or used only from a config directory
that has since been deleted — leaves nothing to discover.

### The limit windows

Subscriptions enforce a rolling 5-hour "session" limit and a rolling 7-day limit.
Neither is anchored to the clock: a window opens on the first request made after
the previous one lapsed, and runs for a fixed span.

The 10-minute rounding this implementation uses is not a guess. Every time the
API refuses a request it reports the exact `resetsAt` for that window, and those
are recorded. Comparing them against local transcript timestamps shows the window
opening on the 10-minute boundary at or before the window's first request.
`claude-tracker verify` re-runs that check against your own data and prints how
far off each reconstructed boundary was:

```
  ✓ Session (5h)   reset 9/10/2026, 9:20:00 AM   0m off
  ✓ Session (5h)   reset 9/9/2026, 12:00:00 PM   0m off
  ~ Weekly (7d)    reset 9/14/2026, 3:00:00 PM   360m off
```

A reported reset that has not yet passed always wins over reconstruction — it
names the current window's exact end, so no inference is needed at all.

Besides these two, Claude Code tracks separate weekly caps for Opus and Sonnet.
Their fill level isn't exposed anywhere the tracker can read, so they appear
only when a refusal reveals one — and the account is then shown blocked on that
limit until it resets.

### Where the ceiling comes from

Anthropic does not publish subscription limits as a token or dollar figure, so a
hardcoded ceiling would be fiction. Two things measure it instead:

- **Exact readings**, with the status line installed. When Claude Code reports a
  window as p% full, the spend in it so far, scaled to 100%, is the ceiling. No
  limit has to be hit.
- **Refusals.** At the moment the API refuses a request the window was full, so
  the spend in it up to the refusal is the ceiling.

Because models draw down quota at very different rates, spend is normalised to a
common unit — list API price — before being compared.

| Label | Meaning |
|---|---|
| exact | reported by Claude Code; nothing estimated |
| measured | two or more refusals on this account |
| approximate | a single refusal |
| borrowed | nothing on this account yet; another account's solid ceiling |
| estimated | nothing measured anywhere yet |

Only solid ceilings — exact, or two or more refusals — are lent to other
accounts. A single refusal can be badly off, and lending it spreads the error
to every account on the plan.

## Accuracy, honestly

- **Exact where a session is running**, with the status line installed.
  Otherwise percentages are estimates, marked `≈`. Reset times are exact
  whenever Claude Code or the API has reported one.
- **Estimates only see this machine** and the machines it syncs with. Usage
  from claude.ai or anywhere else counts against the same limits but leaves no
  trace here; exact readings do include it.
- **Renewal dates assume a monthly cycle**, projected from the subscription
  start, and aren't shown for prepaid or organisation seats.
- **Attribution is per call**, exact from the moment the tracker runs; older
  history leans more on inference, and anything unresolvable is shown as
  unattributed.
- **Weekly Opus and Sonnet caps** show only once a refusal reveals them.
- **History is kept.** Claude Code deletes old transcripts; the tracker's index
  keeps every call it has seen, across upgrades.

## Privacy

Everything stays on this machine, unless you sync it or link it. Synced, the index
is copied to the machines you added, over ssh, and theirs to this one. Linked to
Overlook, what its level names is sent there, and the browsers you trusted can
drive the sessions here ([all of it](#linking-this-machine-to-overlook)). The tracker reads
Claude Code's transcripts and config files, and other agents' session files.
Of their sign-ins it reads only who is signed in - Codex's account, email and
plan from the identity in its `auth.json`, Gemini CLI's active Google account,
Copilot CLI's GitHub user, which way Qwen Code signs in, the names of the
providers opencode is signed into - and never copies, moves or sends a token. It reads and moves sign-ins only to fail over, between profiles on the same machine, never anywhere else. `statusline install` edits only the
`statusLine` key of each profile's `settings.json`, after writing a backup.
From the jobs holding or waiting for the GPU and CPU pool, it reads
`/proc/<pid>/environ` - your own processes only - for two variables,
`CLAUDE_CODE_SESSION_ID` and `PWD`, and keeps nothing else from it.
Notifications go through macOS's own notification centre, and into Slack when it
is set up. With Slack set up, what your sessions say is posted to the channel you
paired it with. Its tokens are kept in
`~/.claude/tracker/slack.json`, readable only by you. A synced machine
can read and drive the sessions on this one, from its Slack or your dashboard
there, only where `claude-tracker sync` says it may drive this machine. A program here holding the director key
(`~/.claude/tracker/director.key`, readable only by you) can start sessions,
and drive the ones it started or you handed it; all of that shows in Slack. One
holding your own key (`~/.claude/tracker/owner.key`, also readable only by you)
can drive any session here, as you. The web server binds
to `127.0.0.1` only and answers only to this machine's own names (`127.0.0.1`,
`localhost`, `::1`), so a website whose name is made to point here reads nothing.
Behind a proxy of your own, add its name with `claude-tracker hosts add <name>`:
whoever gets through that proxy can then read everything, so it has to ask who
they are. The index lives in `~/.claude/tracker/`, a folder only you can open. A sync
connection reaches it only through `sync serve`, which has to show a token kept
in a file only you can read. If you have work go on with another provider
(`claude-tracker fallback`), what that session was asked and answered goes to that
provider with it.

## Development

```sh
node --test                     # unit tests, two trackers syncing, and sessions driven from Slack and the director API - here and on a synced machine - end to end
CT_TEST_SSH=ssh CT_TEST_HOST=me@localhost node --test test/sync.test.js   # the same, over real ssh
python3 bench/run_load.py   # end-to-end realtime test (needs Chrome)
```

The tests run against a scratch database and synthetic fixtures, so they do not
depend on your own usage history.

## Layout

| Path | What it does |
|---|---|
| `src/ingest.js` | incremental transcript scanner |
| `src/accounts.js` | account discovery and attribution |
| `src/windows.js` | rolling-window reconstruction |
| `src/calibrate.js` | learns each plan's ceiling from observed limits |
| `src/watcher.js` | throttled file watching, account-switch detection |
| `src/aggregates.js` | cached per-account totals for cheap live reads |
| `bin/statusline.js` | status-line command: records exact utilization, prints it |
| `src/statusline.js` | installs that command into each profile |
| `src/live.js` | turns status-line snapshots into exact readings |
| `src/notify.js` | deduplicated desktop notifications |
| `src/service.js` | the login service: launchd or systemd |
| `src/update.js` | whether a checkout may be updated, claude-core's update, and what is said of either |
| `src/update-run.js` | one update of the tracker, run by the version it replaces: move, restart, watch, go back |
| `src/replica.js` | what syncing copies between machines, and how it merges |
| `src/sync.js` | the sync connection: ssh, the relay, the protocol |
| `src/failover.js` | which account a profile switches to when its own runs low, and when |
| `src/fallback.js` | whether a session with every account out goes on with another provider, and moving it |
| `src/handoff.js` | what the one that takes over is told |
| `src/panes.js` | the sessions in tmux panes: what each says, and typing into it safely |
| `src/outcomes.js` | the outcome log: the child that keeps it read, and what the API gives of it |
| `src/outcomes-read.js` | that child: one pass over the transcripts and git |
| `src/prompts.js` | what the owner typed, read from this machine's transcripts for a reader on another |
| `src/slack.js` | Slack's Web API and Socket Mode, and Markdown as Slack shows it |
| `src/bridge.js` | a thread per session in Slack, and replies typed back in |
| `src/director.js` | the local API a service drives sessions through, the events it hears, and your key's reach to synced machines |
| `connect.sh` | the line Overlook shows for a new machine: installs this where it isn't, then `link` |
| `src/link.js` | this machine's side of Overlook: what it sends at each level, and the signed commands it does |
| `src/link-client.js` | `claude-tracker link` and `unlink`: connecting, and whom it obeys |
| `src/link-store.js` | what a linked machine keeps on disk, and how it calls Overlook |
| `src/signed.js` | whether a command or a connection is signed by who it says |
| `src/board.js` | the board: its entries, who has a task, who may message whom |
| `src/board-client.js` | a session's side of it: the tool server, the hook, and `claude-tracker board` |
| `src/signin.js` | a profile's sign-in, read and moved the way Claude Code keeps it |
| `src/billing.js` | projects the subscription cycle from its start date |
| `src/agents.js` | other coding agents' sessions: reading, storing, running now, and what the dashboards show of them |
| `src/providers/` | each agent's own ways (Codex, Gemini CLI, Qwen Code, opencode, Copilot CLI, Goose, Kimi Code): its homes, files, sign-in and processes, and its models' prices; and how sessions are driven, one way per agent that can be (Claude Code) |
| `src/api.js` | aggregation for both dashboards |
| `src/context.js` | what each session carries per turn, and caches re-written after a pause |
| `src/box.js` | the shared GPU lease and CPU pool, each job named by its session |
| `src/machine.js` | what uses this machine: every process by project, session and job; the owner's priorities |
| `src/storage.js` | who fills the disks, and what was left behind |
| `src/tui.js` | terminal dashboard |
| `src/server.js` | HTTP API, static files, live updates |
| `web/` | browser dashboard |
| `fakes/` | stand-ins for Slack, Claude Code's terminal and a made-up agent's, for the tests |

## License

MIT
