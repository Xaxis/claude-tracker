import { programFile } from './util.js';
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
 *   pasted                  optional: true when it wants a message of one line pasted too, not typed
 *   clearKeys               the keys, as tmux names them, that empty that box a line at a time
 *   interruptKeys           the keys, as a person writes them, that stop a turn or leave a dialog
 *   titled(title)           optional: { status, waitingFor } when its terminal's title says more than
 *                           `running` can, else null: looked at while it is not idle, and before typing
 *   ready()                 optional: a promise of whether one can be started on this machine:
 *                             { signedIn, steps: [{ what, run, why }] }
 *                           `steps` what the owner has still to do, `run` the command for it. Not
 *                           signed in, a start is refused with them, and one that names no provider
 *                           is not asked whether it meant this one
 *   readOnly({ dir, model, effort, asks }) optional: a promise of null, when one started so may write
 *                           in `dir`, or why it may not. It can change from one moment to the next,
 *                           so it is asked before every start that writes and never kept. With no
 *                           `dir`, whether one could anywhere here. Whatever goes wrong in finding
 *                           out is a reason. Without it, one always may
 *   choices()               a promise of what a start may be given:
 *                             { models: [{ id, label, efforts? }], modelsComplete, efforts }
 *                           a model's own `efforts` where they differ by model;
 *                           `modelsComplete` false when it takes models its list lacks; `efforts` []
 *                           when it takes none, null when it could not be asked. As the program
 *                           itself says, where it can, so the answer does not go stale
 *   start({ model, effort, skipPermissions, dir, board, writes, asks }) the command line that starts
 *                           one, to be run in `dir`; throws for what it can't be told. One with
 *                           `readOnly` starts only to read unless `writes`, given once that has said
 *                           null for the same; `asks` when a person is there to answer what it asks
 *   board                   optional: true when `start` can give it the board (board.js), asked with `board: true`
 *   command(name, arg)      what to type for 'exit', 'compact', 'clear', 'model', 'context' or 'resume';
 *                           null for one it has not: ask, then offer it
 *   mode                    optional: { keys, read(screen) } to change its permission mode and
 *                           read which it is in
 *   account(name, { envFile, profile }) optional: the environment a session on a set-up account
 *                           starts with; throws, saying what to do, until the account is ready
 *   answerIn(profile)       with `account`: how the owner answers a first question there
 *   limited(failure)        whether a turn's `failure` says its account is used up until its limit
 *                           resets, not that a call was refused in passing; `failure.resetsAt`, in
 *                           ms, when it says until when
 *   pool(id, { overview, live }, now) optional: a promise of { out, until }: whether every account
 *                           this session could go on with is out, and when the first is back, null
 *                           when not known. Without it, the one it ran on is all it has
 *   resume(id)              optional: the command line a person goes on with an ended session by
 */
export const DRIVEN = [claude, ...PROVIDERS].filter((p) => p.session);

/** Whose a session is that says no provider: one a tracker or a record from before they were named. */
const BEFORE_NAMED = claude.id;
export const providerIdOf = (id) => id ?? BEFORE_NAMED;

/** How a provider's sessions are driven; null when they are not from here. */
export const driverOf = (id) => DRIVEN.find((p) => p.id === providerIdOf(id))?.session ?? null;
/** What a sentence calls a provider, driven from here or not. */
export const whoIs = (id) => driverOf(id)?.who ?? providerLabel(id);

const readiness = async ({ session }) => (await session.ready?.()) ?? { signedIn: null, steps: [] };

/** Why one of a provider's (or a `session`'s) may not write, as asked now; null when it may. */
export async function whyReadOnly({ session, readOnly = session?.readOnly }, ask = {}) {
  if (!readOnly) return null;
  try { return await readOnly(ask); } catch (err) { return err.message || 'it could not be found out'; }
}

/** The provider a start names, or the only one signed in here whose sessions can do more than read. */
export async function toStart(id = null) {
  if (id != null) return DRIVEN.find((p) => p.id === id) ?? (() => { throw new Error(`provider: one of ${DRIVEN.map((p) => p.id).join(', ')}`); })();
  const could = [];
  for (const p of DRIVEN) if ((await readiness(p)).signedIn !== false) could.push(p);
  if (could.length === 1) return could[0];
  const whys = await Promise.all(could.map((p) => whyReadOnly(p)));
  const able = could.filter((_, i) => !whys[i]);
  if (able.length === 1) return able[0];
  throw new Error(`provider: say which - ${(could.length ? could : DRIVEN).map((p) => p.id).join(', ')}`);
}

/** Throws, saying what to do, unless a provider's program is here and signed in. */
export async function checkReady(provider) {
  const { signedIn, steps } = await readiness(provider);
  if (signedIn !== false) return;
  throw new Error(`${provider.session.who} is not signed in on this machine: ${steps.filter((s) => s.run).map((s) => `${s.what} with \`${s.run}\``).join(', then ')}`);
}

/** Throws unless a provider takes this model and effort: naming the ones it has, where it has said them all. */
export async function checkChoices({ session }, { model = null, effort = null }) {
  if (model == null && effort == null) return;
  const { models, modelsComplete, efforts } = await session.choices();
  if (model != null && modelsComplete && !models.some((m) => m.id === model)) throw new Error(`model: ${session.who} has no ${model} - one of ${models.map((m) => m.id).join(', ')}`);
  const takes = models.find((m) => m.id === model)?.efforts ?? efforts;
  if (effort == null || takes?.includes(effort)) return;
  if (!takes) throw new Error(`effort: could not ask ${session.who} which it takes`);
  throw new Error(takes.length ? `effort: ${session.who} has no ${effort} - one of ${takes.join(', ')}` : `effort: ${session.who} takes none`);
}

/** The commands the director's API can have typed into a session. */
export const COMMANDS = ['compact', 'clear', 'model'];

/** Every provider that can be driven, and what each can do, as its `session` says. */
export const startable = () => Promise.all(DRIVEN.map(async ({ id, label, session }) => ({
  id, label, installed: !!programFile(session.program), ...(await readiness({ session })), readOnly: await whyReadOnly({ session }), ...(await session.choices()),
  can: {
    commands: COMMANDS.filter((c) => session.command(c)),
    permissionModes: !!session.mode, accounts: !!session.account, skipPermissions: takes(session, { skipPermissions: true }), board: !!session.board,
  },
})));
function takes(session, options) {
  try { session.start(options); return true; } catch { return false; }
}
