import path from 'node:path';
import { readText, home, dataHome, statDb, dbOf, hasTable, columns, ms, utc, runs } from './util.js';

/**
 * Goose (Block, now the AAIF's). Its data folder is $GOOSE_PATH_ROOT/data
 * when that is set, else $XDG_DATA_HOME/goose; every session is in
 * sessions/sessions.db there.
 *
 * Since July 2026 each model response is a row of usage_ledger: the session,
 * model, tokens and when, in seconds. Input counts the cache read and written,
 * which are taken out before pricing. A session from before that has one
 * `carried_forward` row holding all it had used so far, with no time of its
 * own: it is not read. `sessions` holds each session's folder.
 *
 * Goose signs into whichever provider its config names, by key in the
 * system's keyring, so its calls are counted to the home.
 */

const DB = path.join('sessions', 'sessions.db');
const num = (v) => Math.max(0, Number(v) || 0);

function read(conn, st, emit) {
  if (hasTable(conn, 'sessions')) {
    const has = columns(conn, 'sessions');
    if (has.has('id') && has.has('updated_at')) {
      const title = ['name', 'description'].find((c) => has.has(c));
      const pick = ['id', 'updated_at', ...['working_dir', 'created_at'].filter((c) => has.has(c)), ...(title ? [`${title} AS title`] : [])].join(', ');
      for (const s of conn.prepare(`SELECT ${pick} FROM sessions WHERE updated_at >= ? ORDER BY updated_at`).iterate(st.sessions ?? 0)) {
        emit.session({ id: s.id, ts: utc(s.created_at), cwd: s.working_dir ?? null, title: typeof s.title === 'string' && s.title ? s.title.slice(0, 200) : null });
        st.sessions = s.updated_at;
      }
    }
  }
  if (!hasTable(conn, 'usage_ledger')) return;
  for (const r of conn.prepare(`SELECT * FROM usage_ledger WHERE id > ? ORDER BY id`).iterate(st.last ?? 0)) {
    st.last = r.id;
    if (r.cost_source === 'carried_forward') continue;
    const input = num(r.input_tokens), read = num(r.cache_read_tokens), write = num(r.cache_write_tokens);
    emit.call({
      id: String(r.id), ts: ms(r.created_timestamp), sessionId: r.session_id, model: r.model ?? null,
      input: Math.max(0, input - read - write), cached: read, cacheWrite: write, output: num(r.output_tokens), context: input,
    });
  }
}

/** Goose's subcommands that are not a session. */
const NOT_A_SESSION = new Set(['configure', 'info', 'update', 'mcp', 'help', 'schedule', 'bench', 'recipe', 'completion',
  'term', 'web', 'project', 'projects', 'version', '--version', '-V', '--help', '-h']);

export default {
  id: 'goose', label: 'Goose', vendor: 'Block', format: 'sqlite',

  homes() {
    const root = process.env.GOOSE_PATH_ROOT;
    const dir = root && path.isAbsolute(root) ? path.join(root, 'data') : path.join(dataHome(), 'goose');
    return statDb(path.join(dir, DB)) ? [{ dir, name: 'goose', isDefault: true }] : [];
  },

  files(h) {
    const f = statDb(path.join(h.dir, DB));
    return f ? [f] : [];
  },

  owns: (h, f) => path.dirname(f) === path.join(h.dir, 'sessions') && /^sessions\.db(?:-wal)?$/.test(path.basename(f)),
  fileFor: (_h, f) => dbOf(f),
  stat: statDb,
  watch: (h) => [{ dir: path.join(h.dir, 'sessions'), recursive: false }],
  read,

  /** The provider its config names: who is behind it, Goose does not say. */
  account(h) {
    const root = process.env.GOOSE_PATH_ROOT;
    const config = root && path.isAbsolute(root) ? path.join(root, 'config')
      : path.join(process.env.XDG_CONFIG_HOME || path.join(home(), '.config'), 'goose');
    const provider = /^GOOSE_PROVIDER:\s*["']?([\w.-]+)/m.exec(readText(path.join(config, 'config.yaml')) ?? '')?.[1] ?? null;
    return { id: `local@${h.dir}`, name: 'Goose', plan: provider };
  },

  isProcess(p) {
    if (p.comm !== 'goose' && !runs(p, /(?:^|\/)goose$/)) return false;
    return !NOT_A_SESSION.has(p.argv[1]);
  },

  /** Its newest session in the folder it runs in, carried on since it started. */
  sessionOf(p, homes, { cwd, db }) {
    const h = homes[0] ?? null;
    const conn = h && cwd && db?.(path.join(h.dir, DB));
    if (!conn || !hasTable(conn, 'sessions') || !columns(conn, 'sessions').has('working_dir')) return { home: h };
    const since = (p.startMs ?? 0) - 10_000;
    for (const s of conn.prepare('SELECT id, updated_at FROM sessions WHERE working_dir = ? ORDER BY updated_at DESC LIMIT 5').all(cwd)) {
      if ((utc(s.updated_at) ?? 0) >= since) return { home: h, file: path.join(h.dir, DB), sessionId: s.id };
    }
    return { home: h };
  },
};
