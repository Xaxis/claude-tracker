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
 */
export const PROVIDERS = [codex, gemini, qwen, opencode, copilot, goose, kimi];

const byId = new Map(PROVIDERS.map((p) => [p.id, p]));

export const providerOf = (id) => byId.get(id) ?? null;
export const providerLabel = (id) => byId.get(id)?.label ?? id;
