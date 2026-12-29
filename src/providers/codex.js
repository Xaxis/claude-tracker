import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { codexSession } from './codex-session.js';
import { readJson, isDir, ms, home, statFile, runs, claims } from './util.js';

/**
 * OpenAI's Codex CLI. Home: $CODEX_HOME, else ~/.codex (and ~/.codex-<name>,
 * the usual way to keep a second sign-in apart).
 *
 * A session is one file, sessions/YYYY/MM/DD/rollout-<local time>-<thread id>.jsonl,
 * appended as it goes and moved whole to archived_sessions/ when archived.
 * Every line is {timestamp, type, payload}:
 *
 *   session_meta        the first line: the thread's id, folder, version, and
 *                       the account it was begun under
 *   turn_context        each turn's model and folder
 *   token_usage_record  one per API response, keyed by its response id (since 0.160)
 *   event_msg           token_count: the thread's running total, and the
 *                       limits the server last reported; task_started /
 *                       task_complete / turn_aborted: whether a turn is open
 *
 * Input counts its cached part and output its reasoning, so both are taken
 * out before pricing. Before token_usage_record a call is the step of the
 * running total between two token_counts, the first from nothing; a total
 * that drops was reset (a full context window) and is a new baseline, not a call.
 *
 * A fork begun before paginated history copies its parent's lines, records
 * and all: a copied record keeps its parent's thread, and is left to the
 * parent's file; a copied total keeps its parent's value and root, so it is
 * the same call again.
 */

const REL = /^(?:sessions\/\d{4}\/\d{2}\/\d{2}|archived_sessions)\/rollout-[^/]+\.jsonl$/;

/** Plan names as Codex shows them. */
const PLANS = { free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', prolite: 'Pro', promax: 'Pro (Max)', team: 'Team',
  business: 'Business', enterprise: 'Enterprise', edu: 'Edu' };
const planName = (p) => (p ? PLANS[p] ?? String(p).replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()) : null);

/** One user in one ChatGPT workspace: limits are kept per both. */
const memberId = (user, account) => (user && account ? `${user}__${account}` : user ?? account ?? null);

/** A server's window, to the minute it means: early versions said 299 for 300. */
const minutes = (m) => (Number.isFinite(m) ? (m % 60 === 59 ? m + 1 : m) : null);

function limits(rl, at, st, emit) {
  if (!rl || typeof rl !== 'object') return;
  const id = rl.limit_id ?? 'codex';
  const windows = rl.primary || rl.secondary
    ? [rl.primary, rl.secondary]
    // Before 0.41 the two windows were flat fields.
    : [{ used_percent: rl.primary_used_percent, window_minutes: rl.primary_window_minutes },
      { used_percent: rl.secondary_used_percent, window_minutes: rl.secondary_window_minutes }];
  const refused = !!rl.rate_limit_reached_type;
  windows.forEach((w, i) => {
    if (!w || !Number.isFinite(w.used_percent)) return;
    const mins = minutes(w.window_minutes);
    const resetsAt = Number.isFinite(w.resets_at) ? w.resets_at * 1000
      : Number.isFinite(w.resets_in_seconds) ? at + w.resets_in_seconds * 1000 : null;
    emit.limit({
      sessionId: st.sessionId, ts: at, account: st.creator,
      type: `${id}:${mins ?? (i ? 'secondary' : 'primary')}`, windowMinutes: mins, pct: w.used_percent, resetsAt,
      status: refused && w.used_percent >= 100 ? 'refused' : 'reading',
    });
  });
  if (rl.plan_type) st.plan = rl.plan_type;
}

/** The tokens of one call, as the tracker counts them: input and output without the parts priced apart. */
function tokens(u) {
  const input = Number(u.input_tokens) || 0, cached = Number(u.cached_input_tokens) || 0;
  const write = Number(u.cache_write_input_tokens) || 0, output = Number(u.output_tokens) || 0;
  const reasoning = Number(u.reasoning_output_tokens) || 0;
  return { input: Math.max(0, input - cached - write), cached, cacheWrite: write, output: Math.max(0, output - reasoning),
    reasoning, context: input };
}

function read(v, st, emit) {
  if (!v || typeof v !== 'object') return;
  // session_index.jsonl: the names threads are given.
  if (typeof v.thread_name === 'string' && typeof v.id === 'string') {
    emit.session({ id: v.id, title: v.thread_name.slice(0, 200) });
    return;
  }
  const p = v.payload;
  if (!p || typeof p !== 'object') return;
  const at = ms(v.timestamp);
  switch (v.type) {
    case 'session_meta': {
      if (st.sessionId) return;   // a fork's copy of its parent's
      const sub = p.source && typeof p.source === 'object' && p.source.subagent;
      st.sessionId = p.id;
      // Whose running totals these are: a fork copies its parent's, and keeps the root's
      // id; a subagent keeps the root's id too, but counts from nothing.
      st.root = sub ? p.id : p.session_id ?? p.forked_from_id ?? p.id;
      st.cwd = p.cwd ?? null;
      if (p.creator_user_id || p.creator_account_id) st.creator = memberId(p.creator_user_id, p.creator_account_id);
      emit.session({ id: p.id, ts: ms(p.timestamp) ?? at, cwd: p.cwd, version: p.cli_version,
        title: sub ? `${p.agent_nickname ?? (typeof sub === 'string' ? sub : 'subagent')} (subagent)` : null });
      return;
    }
    case 'turn_context':
      if (p.model) st.model = p.model;
      if (p.cwd) st.cwd = p.cwd;
      if (st.sessionId && p.model) emit.session({ id: st.sessionId, ts: at, model: p.model });
      return;
    case 'token_usage_record': {
      if (!p.usage || !p.response_id) return;
      st.records = true;
      // A fork's copy of its parent's call: the parent's own file has it, under the parent's account.
      if (p.thread_id && st.sessionId && p.thread_id !== st.sessionId) return;
      emit.call({ uid: `r:${p.response_id}`, id: p.response_id, ts: at, sessionId: p.thread_id ?? st.sessionId,
        model: st.model, account: st.creator, ...tokens(p.usage) });
      return;
    }
    case 'event_msg':
      break;
    default:
      return;
  }
  switch (p.type) {
    case 'token_count': {
      const info = p.info;
      if (info?.model_context_window) st.contextWindow = info.model_context_window;
      limits(p.rate_limits, at, st, emit);
      const total = info?.total_token_usage;
      if (!total) return;
      // A thread's first total counts from nothing; a fork's copies of its parent's do too, as the parent's did.
      const prev = st.total ?? { i: 0, c: 0, w: 0, o: 0, r: 0 };
      st.total = { i: total.input_tokens ?? 0, c: total.cached_input_tokens ?? 0, w: total.cache_write_input_tokens ?? 0,
        o: total.output_tokens ?? 0, r: total.reasoning_output_tokens ?? 0 };
      if (st.records) return;
      const d = { input_tokens: st.total.i - prev.i, cached_input_tokens: st.total.c - prev.c, cache_write_input_tokens: st.total.w - prev.w,
        output_tokens: st.total.o - prev.o, reasoning_output_tokens: st.total.r - prev.r };
      if (Object.values(d).some((x) => x < 0)) return;   // reset: a new baseline
      if (!Object.values(d).some((x) => x > 0)) return;  // the same total again, with new limits
      // Keyed by the totals it brought the thread to, which a fork's copy brings it to as well.
      const key = `${st.total.i}.${st.total.c}.${st.total.o}.${st.total.r}`;
      emit.call({ uid: `t:${st.root}:${key}`, id: `t${key}`, ts: at, sessionId: st.sessionId, model: st.model,
        account: st.creator, ...tokens(d), context: info.last_token_usage?.input_tokens || undefined });
      return;
    }
    case 'task_started': case 'turn_started':
      st.open = p.turn_id ?? true;
      if (p.model_context_window) st.contextWindow = p.model_context_window;
      return;
    case 'task_complete': case 'turn_complete': case 'turn_aborted':
      if (!p.turn_id || st.open === p.turn_id || st.open === true) st.open = null;
      return;
    default:
  }
}

/** Codex's subcommands that are not a session of their own. */
const NOT_A_SESSION = new Set(['login', 'logout', 'completion', 'app-server', 'mcp', 'mcp-server', 'doctor', 'apply', 'a',
  'sandbox', 'debug', 'features', 'cloud', 'queue', 'remote-control', 'migrate-rollouts', 'generate-ts', 'help',
  'responses-api-proxy', 'stdio-to-uds', 'plugin', 'update', 'archive', 'unarchive', 'delete', 'migrate-nfs-db', 'exec-server', '--version', '-V', '--help', '-h']);

function isProcess(p) {
  if (p.comm === 'codex') return !NOT_A_SESSION.has(p.argv[1]);
  // An npm install on an older Node runs the binary under its wrapper.
  return runs(p, /(?:@openai\/codex\/bin\/|(?:^|\/))codex\.js$/) && !NOT_A_SESSION.has(p.argv[2]);
}

export default {
  id: 'codex', label: 'Codex', vendor: 'OpenAI', format: 'jsonl', reportsLimits: true,

  homes() {
    const out = [];
    const seen = new Set();
    const env = process.env.CODEX_HOME;
    const add = (d, isDefault) => {
      const dir = path.resolve(d);
      if (seen.has(dir)) return;
      seen.add(dir);
      if (isDir(path.join(dir, 'sessions')) || fs.existsSync(path.join(dir, 'auth.json'))) out.push({ dir, name: path.basename(dir), isDefault });
    };
    if (env) add(env, true);
    add(path.join(home(), '.codex'), !env);
    let names = [];
    try { names = fs.readdirSync(home()); } catch { /* no home */ }
    for (const n of names) if (/^\.codex-[\w.-]+$/.test(n)) add(path.join(home(), n), false);
    return out;
  },

  files(h) {
    const out = [];
    const list = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
    const add = (f) => { const s = statFile(f); if (s) out.push(s); };
    const sessions = path.join(h.dir, 'sessions');
    for (const y of list(sessions)) for (const m of list(path.join(sessions, y))) for (const d of list(path.join(sessions, y, m))) {
      for (const f of list(path.join(sessions, y, m, d))) if (/^rollout-.*\.jsonl$/.test(f)) add(path.join(sessions, y, m, d, f));
    }
    for (const f of list(path.join(h.dir, 'archived_sessions'))) if (/^rollout-.*\.jsonl$/.test(f)) add(path.join(h.dir, 'archived_sessions', f));
    add(path.join(h.dir, 'session_index.jsonl'));
    // Oldest first: a parent before the forks that copy it.
    return out.sort((a, b) => (a.path < b.path ? -1 : 1));
  },

  owns(h, f) {
    const rel = path.relative(h.dir, f).split(path.sep).join('/');
    return REL.test(rel) || rel === 'session_index.jsonl';
  },

  watch: (h) => [{ dir: path.join(h.dir, 'sessions'), recursive: true }, { dir: path.join(h.dir, 'archived_sessions'), recursive: false }],
  read,

  /**
   * Who is signed in: a ChatGPT account (the user and workspace its id token
   * names), or an API key, named by its last characters.
   */
  account(h) {
    const a = readJson(path.join(h.dir, 'auth.json'));
    if (!a) return null;
    const key = a.OPENAI_API_KEY;
    if (a.auth_mode === 'apikey' || (key && !a.tokens)) {
      if (!key) return null;
      return { id: `apikey-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 12)}`, name: `API key …${String(key).slice(-4)}`, plan: 'API key' };
    }
    const c = claims(a.tokens?.id_token);
    if (!c) return null;
    const auth = c['https://api.openai.com/auth'] ?? {};
    const id = memberId(auth.chatgpt_user_id ?? auth.user_id, auth.chatgpt_account_id ?? a.tokens?.account_id);
    if (!id) return null;
    return { id, email: c.email ?? c['https://api.openai.com/profile']?.email ?? null, plan: planName(auth.chatgpt_plan_type) };
  },

  isProcess,

  /**
   * The rollout a running Codex writes: the one it holds open, else the one
   * its command line resumes, else the newest begun in its folder since it started.
   */
  sessionOf(p, homes, { cwd }) {
    const env = p.env?.() ?? {};
    const want = env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(home(), '.codex');
    const h = homes.find((x) => x.dir === want) ?? homes.find((x) => x.isDefault) ?? homes[0] ?? null;
    if (!h) return { home: null };
    const open = (p.files?.() ?? []).find((f) => /\/rollout-[^/]+\.jsonl$/.test(f) && f.startsWith(h.dir + path.sep));
    if (open) return { home: h, file: open };
    const i = p.argv.findIndex((a) => a === 'resume' || a === 'fork');
    const named = i > 0 && p.argv[i] === 'resume' ? p.argv.slice(i + 1).find((a) => /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(a)) : null;
    const since = (p.startMs ?? 0) - 10_000;
    const recent = [];
    const sessions = path.join(h.dir, 'sessions');
    // Its day's folder is in local time; look at the last two.
    for (const back of [0, 1]) {
      const d = new Date(Date.now() - back * 86_400_000);
      const dir = path.join(sessions, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
      let names = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const n of names) {
        if (!n.endsWith('.jsonl')) continue;
        if (named && n.includes(named)) return { home: h, file: path.join(dir, n) };
        const f = statFile(path.join(dir, n));
        if (f && f.mtime >= since) recent.push(f);
      }
    }
    recent.sort((a, b) => b.mtime - a.mtime);
    for (const f of recent) {
      // The first line says whose folder it is.
      let first = '';
      try {
        const fd = fs.openSync(f.path, 'r');
        try { const buf = Buffer.alloc(16384); first = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString('utf8').split('\n')[0]; } finally { fs.closeSync(fd); }
      } catch { continue; }
      try { if (JSON.parse(first)?.payload?.cwd === cwd) return { home: h, file: f.path }; } catch { /* cut short */ }
    }
    return { home: h };
  },

  status: (st) => (st?.open ? 'busy' : 'idle'),
  session: codexSession(isProcess),
};
