import fs from 'node:fs';
import path from 'node:path';
import { readJson, isDir, statDb, dbOf, hasTable, parse, ms, dataHome, runs } from './util.js';

/**
 * opencode: every session in one SQLite database, $XDG_DATA_HOME/opencode/opencode.db
 * (opencode-<channel>.db for a preview channel; OPENCODE_DB names another).
 *
 * Since 2.0 each API call is an assistant row of `session_message`, its `data`
 * JSON holding the model ({id, providerID}), the tokens ({input, output,
 * reasoning, cache: {read, write}} - input without the cache, output without
 * the reasoning) and when it was made; `session_v2` holds each session's
 * folder and title. Before, `part` rows of type step-finish held each call,
 * and their `message` the model. A database upgraded keeps both, with the same
 * ids: then only the newer tables are read.
 *
 * opencode signs into many providers at once, none by name, so its calls are
 * counted to the home itself.
 */

function calls(conn, st, emit) {
  const v2 = hasTable(conn, 'session_message');
  if (v2 && hasTable(conn, 'session_v2')) {
    for (const s of conn.prepare(`SELECT id, directory, title, time_created, time_updated FROM session_v2
        WHERE time_updated >= ? ORDER BY time_updated`).iterate(st.sessions ?? 0)) {
      emit.session({ id: s.id, ts: s.time_created, cwd: s.directory, title: s.title });
      st.sessions = s.time_updated;
    }
  }
  if (v2) {
    // A step's row is written as it starts and again as it streams: read on from the last one changed.
    for (const r of conn.prepare(`SELECT id, session_id, time_created, time_updated, data FROM session_message
        WHERE type IN ('assistant', 'compaction') AND time_updated >= ? ORDER BY time_updated`).iterate(st.v2 ?? 0)) {
      st.v2 = r.time_updated;
      const d = parse(r.data);
      const t = d?.tokens;
      if (!t) continue;
      emit.call({
        id: r.id, ts: ms(d.time?.created) ?? r.time_created, sessionId: r.session_id, model: d.model?.id ?? null,
        input: t.input, cached: t.cache?.read, cacheWrite: t.cache?.write, output: t.output, reasoning: t.reasoning,
      });
    }
    return;
  }
  if (hasTable(conn, 'part') && hasTable(conn, 'message')) {
    if (hasTable(conn, 'session')) {
      for (const s of conn.prepare(`SELECT id, data, time_created, time_updated FROM session WHERE time_updated >= ?
          ORDER BY time_updated`).iterate(st.sessions ?? 0)) {
        const d = parse(s.data);
        emit.session({ id: s.id, ts: s.time_created, cwd: d?.directory ?? null, title: d?.title ?? null });
        st.sessions = s.time_updated;
      }
    }
    for (const r of conn.prepare(`SELECT p.id, p.session_id, p.time_created, p.time_updated, p.data, m.data mdata FROM part p
        JOIN message m ON m.id = p.message_id
        WHERE p.time_updated >= ? AND json_extract(p.data, '$.type') = 'step-finish' ORDER BY p.time_updated`).iterate(st.v1 ?? 0)) {
      st.v1 = r.time_updated;
      const d = parse(r.data), m = parse(r.mdata);
      const t = d?.tokens;
      if (!t) continue;
      emit.call({
        id: r.id, ts: r.time_created, sessionId: r.session_id, model: m?.modelID ?? null,
        input: t.input, cached: t.cache?.read, cacheWrite: t.cache?.write, output: t.output, reasoning: t.reasoning,
      });
    }
  }
}

export default {
  id: 'opencode', label: 'opencode', vendor: 'opencode', format: 'sqlite',

  homes() {
    const d = path.join(dataHome(), 'opencode');
    return isDir(d) && this.files({ dir: d }).length ? [{ dir: d, name: 'opencode', isDefault: true }] : [];
  },

  files(h) {
    if (process.env.OPENCODE_DB) {
      const f = statDb(path.resolve(h.dir, process.env.OPENCODE_DB));
      return f ? [f] : [];
    }
    let names = [];
    try { names = fs.readdirSync(h.dir); } catch { return []; }
    return names.filter((n) => /^opencode(?:-[\w.-]+)?\.db$/.test(n)).map((n) => statDb(path.join(h.dir, n))).filter(Boolean);
  },

  owns: (h, f) => path.dirname(f) === h.dir && /^opencode(?:-[\w.-]+)?\.db(?:-wal)?$/.test(path.basename(f)),
  fileFor: (_h, f) => dbOf(f),
  stat: statDb,
  watch: (h) => [{ dir: h.dir, recursive: false }],
  read: calls,

  account(h) {
    // Which providers it is signed into: no one by name.
    const auth = readJson(path.join(h.dir, 'auth.json'));
    const via = auth && typeof auth === 'object' ? Object.keys(auth).slice(0, 4).join(', ') : '';
    return { id: `local@${h.dir}`, name: 'opencode', plan: via || null };
  },

  isProcess: (p) => p.comm === 'opencode' || runs(p, /(?:^|\/)opencode(?:\.js)?$|opencode-ai\//),

  /** Its newest session in the folder it runs in, begun or carried on since it started. */
  sessionOf(p, homes, { cwd, db }) {
    const h = homes[0] ?? null;
    if (!h || !cwd || !db) return { home: h };
    for (const f of this.files(h)) {
      const conn = db(f.path);
      if (!conn || !hasTable(conn, 'session_v2')) continue;
      const s = conn.prepare(`SELECT id FROM session_v2 WHERE directory = ? AND time_updated >= ? ORDER BY time_updated DESC LIMIT 1`)
        .get(cwd, (p.startMs ?? 0) - 10_000);
      if (s) return { home: h, file: f.path, sessionId: s.id };
    }
    return { home: h };
  },
};
