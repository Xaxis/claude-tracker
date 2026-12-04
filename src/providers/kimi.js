import fs from 'node:fs';
import path from 'node:path';
import { readJson, readText, isDir, home, statFile, runs } from './util.js';

/**
 * Moonshot's Kimi Code. Home: $KIMI_CODE_HOME, else ~/.kimi-code. A session
 * is a folder, sessions/<workspace>/<session id>/, its agents' records each
 * in agents/<agent>/wire.jsonl - the main agent's in agents/main/ - and the
 * directory it works in, its start and any title in state.json.
 * session_index.jsonl, in the home, names each session's directory too, in
 * versions before it moved to a database.
 *
 * A call is a `usage.record` line: the agent, model and tokens, with no id,
 * so each is numbered by its place in its file. inputOther is input without
 * the cache, read or written. The same usage rides on the assistant's
 * message too: only the record is counted.
 *
 * The Python kimi-cli before it (~/.kimi) is not read: it is no longer kept
 * up, and Kimi Code takes its sessions over.
 */

const num = (v) => Math.max(0, Number(v) || 0);
const list = (d) => { try { return fs.readdirSync(d); } catch { return []; } };

// Where each session works, as the home's index says, read again when it changes.
const indexes = new Map();   // home dir -> { mtime, byId }
function workDirs(dir) {
  const f = statFile(path.join(dir, 'session_index.jsonl'));
  const known = indexes.get(dir);
  if (known && known.mtime === f?.mtime) return known.byId;
  const byId = new Map();
  for (const line of (readText(path.join(dir, 'session_index.jsonl')) ?? '').split('\n')) {
    try { const e = JSON.parse(line); if (e?.sessionId) byId.set(e.sessionId, e.workDir ?? null); } catch { /* a line cut short */ }
  }
  indexes.set(dir, { mtime: f?.mtime, byId });
  return byId;
}

/** A wire file's session: its folder, three up. */
const sessionDirOf = (file) => path.dirname(path.dirname(path.dirname(file)));

function read(v, st, emit) {
  if (!v || typeof v !== 'object') return;
  if (!st.sessionId) {
    const dir = sessionDirOf(st.file);
    st.sessionId = path.basename(dir);
    st.agent = path.basename(path.dirname(st.file));
    const home = path.dirname(path.dirname(path.dirname(dir)));
    const s = readJson(path.join(dir, 'state.json')) ?? {};
    st.cwd = (typeof s.cwd === 'string' ? s.cwd : null) ?? workDirs(home).get(st.sessionId) ?? null;
    const at = Number.isFinite(s.createdAt) ? s.createdAt : Number.isFinite(v.created_at) ? v.created_at : null;
    emit.session({ id: st.sessionId, ts: at, cwd: st.cwd, title: typeof s.title === 'string' && s.title ? s.title.slice(0, 200) : null });
  }
  if (v.type !== 'usage.record' || !v.usage) return;
  st.n = (st.n ?? 0) + 1;
  const u = v.usage;
  const input = num(u.inputOther), cached = num(u.inputCacheRead), write = num(u.inputCacheCreation);
  if (v.model) st.model = v.model;
  emit.call({
    id: `${st.agent}:${st.n}`, ts: Number.isFinite(v.time) ? v.time : null, sessionId: st.sessionId, model: v.model ?? st.model ?? null,
    input, cached, cacheWrite: write, output: num(u.output),
    // A subagent's prompt, or a prediction's, is not the session's context.
    context: st.agent === 'main' && v.usageScope !== 'prediction' ? input + cached + write : 0,
  });
}

const NOT_A_SESSION = new Set(['login', 'logout', 'mcp', 'config', 'update', 'help', '--version', '-v', '-V', '--help', '-h']);
const SCRIPT = /@moonshot-ai\/kimi-code\/|(?:^|\/)kimi(?:-code)?(?:\.js)?$/;

export default {
  id: 'kimi', label: 'Kimi Code', vendor: 'Moonshot', format: 'jsonl',

  homes() {
    const dir = process.env.KIMI_CODE_HOME ? path.resolve(process.env.KIMI_CODE_HOME) : path.join(home(), '.kimi-code');
    return isDir(path.join(dir, 'sessions')) ? [{ dir, name: path.basename(dir), isDefault: true }] : [];
  },

  files(h) {
    const out = [];
    const sessions = path.join(h.dir, 'sessions');
    for (const ws of list(sessions)) for (const sid of list(path.join(sessions, ws))) {
      const agents = path.join(sessions, ws, sid, 'agents');
      for (const a of list(agents)) { const f = statFile(path.join(agents, a, 'wire.jsonl')); if (f) out.push(f); }
    }
    return out;
  },

  owns(h, f) {
    const rel = path.relative(h.dir, f).split(path.sep);
    return rel.length === 6 && rel[0] === 'sessions' && rel[3] === 'agents' && rel[5] === 'wire.jsonl';
  },

  watch: (h) => [{ dir: path.join(h.dir, 'sessions'), recursive: true }],
  read,

  /** Who is signed in: no file says, so the home stands for it. */
  account: (h) => ({ id: `local@${h.dir}`, name: 'Kimi Code', plan: null }),

  isProcess(p) {
    if (p.comm === 'kimi' || p.comm === 'kimi-code') return !NOT_A_SESSION.has(p.argv[1]);
    if (!runs(p, SCRIPT)) return false;
    const i = p.argv.findIndex((a, k) => k > 0 && SCRIPT.test(a));
    return !NOT_A_SESSION.has(p.argv[i + 1]);
  },

  /** The main agent's record of its newest session in the folder it runs in, written since it started. */
  sessionOf(p, homes, { cwd }) {
    const env = p.env?.() ?? {};
    const want = env.KIMI_CODE_HOME ? path.resolve(env.KIMI_CODE_HOME) : path.join(home(), '.kimi-code');
    const h = homes.find((x) => x.dir === want) ?? homes[0] ?? null;
    if (!h || !cwd) return { home: h };
    const since = (p.startMs ?? 0) - 10_000;
    const ids = new Set([...workDirs(h.dir)].filter(([, w]) => w === cwd).map(([id]) => id));
    let best = null;
    const sessions = path.join(h.dir, 'sessions');
    for (const ws of list(sessions)) for (const sid of list(path.join(sessions, ws))) {
      if (!ids.has(sid) && readJson(path.join(sessions, ws, sid, 'state.json'))?.cwd !== cwd) continue;
      const f = statFile(path.join(sessions, ws, sid, 'agents', 'main', 'wire.jsonl'));
      if (f && f.mtime >= since && (!best || f.mtime > best.f.mtime)) best = { f, sid };
    }
    return best ? { home: h, file: best.f.path, sessionId: best.sid } : { home: h };
  },
};
