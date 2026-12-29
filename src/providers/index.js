import claude from './claude.js';
import codex from './codex.js';
import gemini from './gemini.js';
import qwen from './qwen.js';
import opencode from './opencode.js';
import copilot from './copilot.js';
import goose from './goose.js';
import kimi from './kimi.js';

/**
 * The coding agents besides Claude Code whose sessions the tracker follows.
 *
 * Each one is a module that knows only its own agent's ways: where its homes
 * are (the config directory a session runs under, as ~/.claude is Claude's),
 * which files hold its sessions, how to read a call out of them, who is signed
 * in, and which running processes are its sessions. Everything shared - storing,
 * syncing, pricing, showing - is agents.js's, and works the same for each.
 *
 * A provider:
 *   id, label, vendor       'codex', 'Codex', 'OpenAI'
 *   reportsLimits           true when the agent writes its account's limits down
 *   homes()                 [{ dir, name, isDefault }]: every home on this machine
 *   files(home)             [{ path, size, mtime }]: every session file under it
 *   owns(home, file)        whether a changed path is one of its session files
 *   watch(home)             [{ dir, recursive }]: what to watch for new writes
 *   format                  'jsonl', read on from where it stopped; 'json', read whole when it
 *                           changes; or 'sqlite', a database read from a cursor kept in `st`
 *   formatOf(file)          instead of `format`, when it differs by file
 *   read(entry, st, emit)   one parsed line (jsonl), the whole document (json) or a read-only
 *                           connection (sqlite); `st` is the file's own state, kept between
 *                           reads, with `st.file` its path; `emit` takes call(), limit() and
 *                           session() records (agents.js says what each holds)
 *   fileFor(home, path)     optional: the file a changed path stands for (a database's -wal)
 *   stat(file)              optional: { path, size, mtime } of it, when not the file's own
 *   account(home)           who is signed into it now: { id, email, name, plan } or null
 *   isProcess(p)            whether a process ({ comm, argv }) is one of its sessions
 *   sessionOf(p, homes, ctx) the running process's { home, file, sessionId }, as far as it can
 *                           tell; ctx is { cwd, byPid, db(path) -> read-only connection }
 *   status(st, { written, now }) optional: 'busy' or 'idle', from the file's state
 *   session                 optional: how its sessions are driven, below
 */
export const PROVIDERS = [codex, gemini, qwen, opencode, copilot, goose, kimi];

export const providerOf = (id) => PROVIDERS.find((p) => p.id === id) ?? null;
export const providerLabel = (id) => providerOf(id)?.label ?? id;

/**
 * The providers whose sessions can be driven from here: started, typed into,
 * read, interrupted and ended, in a tmux pane, as from the keyboard. What is
 * the same for all of them - finding the pane, checking it before every key,
 * following the transcript, turns, Slack, the director - is panes.js's,
 * turns.js's and theirs, and asks the provider's `session` for the rest. None
 * comes before another: a start says which, unless there is only one.
 *
 *   who                     what a sentence calls it: 'Claude'
 *   program                 the pane's foreground command while it runs, as tmux names it
 *   running(fresh)          Map of pid -> each session's process:
 *                             { sessionId, pid, cwd, name, profile, status, waitingFor, statusAt,
 *                               startedAt, version, pane, home }
 *                           `status` is 'busy', 'waiting' (on the person: `waitingFor` says for
 *                           what), 'idle', a word of its own for a kind of idle, or null when it
 *                           cannot tell; `pane` its tmux pane, null outside one; `home` its own
 *                           note, not looked into. `fresh` while a start has yet to show up
 *   headless(args)          whether a command line is a run with no one at a keyboard
 *   transcript(entry, cwd)  the session's transcript, one JSON record a line; null before it has one
 *   read(record, state)     what one record adds to the conversation: a list of
 *                             { kind: 'prompt', text, command?, queued? }  typed by the person
 *                             { kind: 'midturn', text }                    typed while it worked
 *                             { kind: 'text', text, tools, failure? }      written by it, with what it did before
 *                             { kind: 'note', text }                       'interrupted', or a command's output
 *                           each with `at` and `uuid`. `state` is kept between records, and shown
 *                           from: tools (not yet carried by a text), turnTools, lastTool, said,
 *                           title, cwd. Its `origins` alone outlives a restart (turn_index)
 *   before(text, state)     the title and folder said in lines a resumed read starts after
 *   when(record)            its time in ms, NaN without one
 *   turnLine(buf, from, end, all) whether a line can hold a prompt or, with `all`, an answer:
 *                           told from its bytes, so the rest of a huge transcript is never parsed
 *   options(screen)         the choices a dialog on screen offers: [{ label, keys }]
 *   dialog(screen)          the dialog itself: { title, body: [{ text, code }] }, or null
 *   inputBox(raw)           { text } typed in its input box, from a screen with its colours; null
 *                           when none shows
 *   clearKeys               the keys, as tmux names them, that empty that box a line at a time
 *   interruptKeys           the keys, as a person writes them, that stop a turn or leave a dialog
 *   start({ model, skipPermissions }) the command line that starts one; throws for what it can't be told
 *   command(name, arg)      what to type for 'exit', 'compact', 'clear', 'model', 'context' or 'resume';
 *                           null for one it has not: ask, then offer it
 *   mode                    optional: { keys, read(screen) } to change its permission mode and
 *                           read which it is in
 *   account(name, { envFile, profile }) optional: the environment a session on a set-up account
 *                           starts with; throws, saying what to do, until the account is ready
 *   answerIn(profile)       with `account`: how the owner answers a first question there
 */
export const DRIVEN = [claude, ...PROVIDERS].filter((p) => p.session);

/** Whose a session is that says no provider: one a tracker or a record from before they were named. */
const BEFORE_NAMED = claude.id;

/** How a provider's sessions are driven; null when they are not from here. */
export const driverOf = (id) => DRIVEN.find((p) => p.id === (id ?? BEFORE_NAMED))?.session ?? null;
/** What a sentence calls a provider, driven from here or not. */
export const whoIs = (id) => driverOf(id)?.who ?? providerLabel(id);

/** The provider a start names, or the only one there is. */
export function toStart(id = null) {
  const names = DRIVEN.map((p) => p.id).join(', ');
  if (id == null && DRIVEN.length === 1) return DRIVEN[0];
  if (id == null) throw new Error(`provider: say which - ${names}`);
  return DRIVEN.find((p) => p.id === id) ?? (() => { throw new Error(`provider: one of ${names}`); })();
}
