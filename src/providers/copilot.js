import fs from 'node:fs';
import path from 'node:path';
import { readJson, home, statFile, statDb, dbOf, hasTable, columns, utc, runs } from './util.js';

/**
 * GitHub's Copilot CLI. Home: $COPILOT_HOME, else ~/.copilot.
 *
 * Its calls are in session-store.db, table assistant_usage_events: one row a
 * request, with the session, model and tokens. Input counts the cache read
 * and written, and output the reasoning, so both are taken out before
 * pricing. Each row also carries Copilot's own premium-request charge
 * (total_nano_aiu); that is not dollars, and is not used. `sessions` holds
 * each session's folder and summary. Copilot keeps the database closed source,
 * so this is read as others who read real ones found it.
 *
 * A running session writes its events to session-state/<session id>/events.jsonl.
 */

const DB = 'session-store.db';
const num = (v) => Math.max(0, Number(v) || 0);

function read(conn, st, emit) {
  if (hasTable(conn, 'sessions')) {
    const has = columns(conn, 'sessions');
    if (has.has('id') && has.has('updated_at')) {
      const pick = ['id', 'updated_at', ...['cwd', 'summary', 'created_at'].filter((c) => has.has(c))].join(', ');
      for (const s of conn.prepare(`SELECT ${pick} FROM sessions WHERE updated_at >= ? ORDER BY updated_at`).iterate(st.sessions ?? 0)) {
        emit.session({ id: s.id, ts: utc(s.created_at), cwd: s.cwd ?? null, title: typeof s.summary === 'string' ? s.summary.slice(0, 200) : null });
        st.sessions = s.updated_at;
      }
    }
  }
  if (!hasTable(conn, 'assistant_usage_events')) return;
  // Copilot makes the database again when it is deleted: its rows start over.
  const top = conn.prepare('SELECT MAX(id) m FROM assistant_usage_events').get()?.m ?? 0;
  if (top < (st.last ?? 0)) st.last = 0;
  for (const r of conn.prepare('SELECT * FROM assistant_usage_events WHERE id > ? ORDER BY id').iterate(st.last ?? 0)) {
    st.last = r.id;
    const input = num(r.input_tokens), read = num(r.cache_read_tokens), write = num(r.cache_write_tokens);
    const out = num(r.output_tokens), reasoning = Math.min(out, num(r.reasoning_tokens));
    // Keyed by what survives the database being made again, not by its row id.
    emit.call({
      uid: `u:${r.session_id}:${r.turn_index ?? ''}:${r.created_at}:${r.model ?? ''}`, ts: utc(r.created_at), sessionId: r.session_id,
      model: r.model ?? r.copilot_usage_model ?? null,
      input: Math.max(0, input - read - write), cached: read, cacheWrite: write, output: out - reasoning, reasoning, context: input,
    });
  }
}

const NOT_A_SESSION = new Set(['help', 'login', 'logout', 'mcp', 'plugin', 'update', 'version', '--version', '-v', '--help', '-h']);
const SCRIPT = /@github\/copilot\/|(?:^|\/)copilot(?:\.js)?$/;

export default {
  id: 'copilot', label: 'Copilot CLI', vendor: 'GitHub', format: 'sqlite',

  homes() {
    const dir = process.env.COPILOT_HOME ? path.resolve(process.env.COPILOT_HOME) : path.join(home(), '.copilot');
    return statFile(path.join(dir, DB)) ? [{ dir, name: path.basename(dir), isDefault: true }] : [];
  },

  files(h) {
    const f = statDb(path.join(h.dir, DB));
    return f ? [f] : [];
  },

  owns: (h, f) => path.dirname(f) === h.dir && /^session-store\.db(?:-wal)?$/.test(path.basename(f)),
  fileFor: (_h, f) => dbOf(f),
  stat: statDb,
  watch: (h) => [{ dir: h.dir, recursive: false }],
  read,

  /** The GitHub user it last signed in as. */
  account(h) {
    const c = readJson(path.join(h.dir, 'config.json')) ?? {};
    const u = c.last_logged_in_user ?? (Array.isArray(c.logged_in_users) ? c.logged_in_users[0] : null);
    if (!u?.login) return null;
    let host = 'github.com';
    try { host = new URL(u.host).host || host; } catch { /* github.com */ }
    return { id: `${host}/${String(u.login).toLowerCase()}`, name: host === 'github.com' ? u.login : `${u.login} (${host})`, plan: 'Copilot' };
  },

  isProcess(p) {
    if (p.comm === 'copilot') return !NOT_A_SESSION.has(p.argv[1]);
    if (!runs(p, SCRIPT)) return false;
    const i = p.argv.findIndex((a, k) => k > 0 && SCRIPT.test(a));
    return !NOT_A_SESSION.has(p.argv[i + 1]);
  },

  /**
   * The session a running Copilot writes: the events file it holds open, else
   * its newest one in session-state/ since it started that names its folder.
   */
  sessionOf(p, homes, { cwd, db }) {
    const env = p.env?.() ?? {};
    const want = env.COPILOT_HOME ? path.resolve(env.COPILOT_HOME) : path.join(home(), '.copilot');
    const h = homes.find((x) => x.dir === want) ?? homes[0] ?? null;
    if (!h) return { home: null };
    const state = path.join(h.dir, 'session-state');
    const open = (p.files?.() ?? []).find((f) => f.startsWith(state + path.sep) && f.endsWith(`${path.sep}events.jsonl`));
    if (open) return { home: h, file: open, sessionId: path.basename(path.dirname(open)) };
    const conn = db?.(path.join(h.dir, DB));
    if (conn && cwd && hasTable(conn, 'sessions') && columns(conn, 'sessions').has('cwd')) {
      const since = (p.startMs ?? 0) - 10_000;
      for (const s of conn.prepare('SELECT id, updated_at FROM sessions WHERE cwd = ? ORDER BY updated_at DESC LIMIT 5').all(cwd)) {
        const events = path.join(state, String(s.id), 'events.jsonl');
        const f = statFile(events);
        if ((f?.mtime ?? utc(s.updated_at) ?? 0) >= since) return { home: h, file: f ? events : null, sessionId: s.id };
      }
    }
    return { home: h };
  },
};
