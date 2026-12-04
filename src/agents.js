import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { db, tx } from './db.js';
import { tildify } from './paths.js';
import { PROVIDERS, providerOf, providerLabel } from './providers/index.js';
import { agentCost, agentModelLabel, agentContextWindow, AGENT_PRICING_ID } from './providers/pricing.js';
import { remoteMachines, machineNameOf } from './replica.js';

/**
 * Sessions of coding agents other than Claude Code - Codex, Gemini CLI, Qwen
 * Code, opencode, Copilot CLI, Goose, Kimi Code - followed the way Claude's
 * are: every call and its tokens, priced at the model maker's list API rates;
 * the limits the agent reports; who is signed in; and which sessions are
 * running now, with what each carries into a turn.
 *
 * Each agent's own ways live in providers/. This is what they share: reading
 * their session files on from where it stopped, storing what they say, and
 * putting it together for the dashboards. None of it touches Claude's tables,
 * so Claude's attribution, windows and failover never see another agent's call.
 */

/* --- homes and who is signed into them -------------------------------------- */

let homesMemo = null, homesAt = 0;

/** Every agent home on this machine, looked for at most every 30 s. */
export function agentHomes(fresh = false) {
  if (fresh || !homesMemo || Date.now() - homesAt > 30_000) {
    homesMemo = PROVIDERS.flatMap((p) => {
      try { return p.homes().map((h) => ({ ...h, provider: p.id })); } catch { return []; }
    });
    homesAt = Date.now();
  }
  return homesMemo;
}

const accountKey = (provider, id) => (id ? `${provider}:${id}` : null);

// Who each home was last seen signed into, and when that was last written down.
const signedIn = new Map();   // home dir -> { key, at, json }
const RESEEN_MS = 10 * 60_000;

/**
 * Who is signed into `home` now, written down when it changes and every ten
 * minutes while it holds. Returns the account's key, or null.
 */
function observeHome(home, now = Date.now()) {
  const p = providerOf(home.provider);
  let a = null;
  try { a = p.account(home); } catch { /* unreadable: nobody, for now */ }
  const key = accountKey(home.provider, a?.id);
  const prev = signedIn.get(home.dir);
  const json = JSON.stringify(a ?? null);
  if (key && (!prev || prev.json !== json || now - prev.at > RESEEN_MS)) {
    db().prepare(`INSERT INTO agent_accounts (account, provider, email, name, plan, config_dir, first_seen, last_seen)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(account) DO UPDATE SET email = COALESCE(excluded.email, agent_accounts.email),
        name = COALESCE(excluded.name, agent_accounts.name), plan = COALESCE(excluded.plan, agent_accounts.plan),
        config_dir = excluded.config_dir, first_seen = MIN(agent_accounts.first_seen, excluded.first_seen),
        last_seen = MAX(agent_accounts.last_seen, excluded.last_seen)`)
      .run(key, home.provider, a.email ?? null, a.name ?? null, a.plan ?? null, home.dir, now, now);
    signedIn.set(home.dir, { key, at: now, json });
  } else if (!key) signedIn.set(home.dir, { key: null, at: now, json });
  return key;
}

/** The account signed into `home` as last seen, reading it if it never was. */
const homeAccount = (home) => (signedIn.has(home.dir) ? signedIn.get(home.dir).key : observeHome(home));

/** Look at every home's sign-in now: the watcher's poll, so a switch shows within seconds. */
export function observeAgentAccounts() {
  let changed = false;
  for (const h of agentHomes()) {
    const before = signedIn.get(h.dir)?.key;
    if (observeHome(h) !== before && before !== undefined) changed = true;
  }
  return changed;
}

/* --- reading session files -------------------------------------------------- */

const STMT = {};
function prepare() {
  const d = db();
  STMT.call ||= d.prepare(`INSERT INTO agent_calls (call_id, provider, ts, session_id, model, input_tokens, cached_tokens,
      cache_write, output_tokens, reasoning_tokens, context_tokens, cost_usd, config_dir, account)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(call_id) DO UPDATE SET input_tokens = excluded.input_tokens, cached_tokens = excluded.cached_tokens,
      cache_write = excluded.cache_write, output_tokens = excluded.output_tokens, reasoning_tokens = excluded.reasoning_tokens,
      context_tokens = excluded.context_tokens, cost_usd = excluded.cost_usd, model = COALESCE(excluded.model, agent_calls.model)
    WHERE excluded.output_tokens + excluded.reasoning_tokens > agent_calls.output_tokens + agent_calls.reasoning_tokens
       OR excluded.input_tokens + excluded.cached_tokens > agent_calls.input_tokens + agent_calls.cached_tokens`);
  STMT.session ||= d.prepare(`INSERT INTO agent_sessions (session_id, provider, first_ts, last_ts, cwd, project, model, version, title, config_dir, account)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(session_id) DO UPDATE SET
      first_ts = MIN(COALESCE(agent_sessions.first_ts, excluded.first_ts), COALESCE(excluded.first_ts, agent_sessions.first_ts)),
      last_ts = MAX(COALESCE(agent_sessions.last_ts, excluded.last_ts), COALESCE(excluded.last_ts, agent_sessions.last_ts)),
      cwd = COALESCE(excluded.cwd, agent_sessions.cwd), project = COALESCE(excluded.project, agent_sessions.project),
      model = COALESCE(excluded.model, agent_sessions.model), version = COALESCE(excluded.version, agent_sessions.version),
      title = COALESCE(excluded.title, agent_sessions.title), config_dir = COALESCE(agent_sessions.config_dir, excluded.config_dir),
      account = COALESCE(excluded.account, agent_sessions.account)`);
  STMT.lastLimit ||= d.prepare('SELECT pct, resets_at FROM agent_limits WHERE session_id = ? AND limit_type = ? ORDER BY ts DESC LIMIT 1');
  STMT.limit ||= d.prepare(`INSERT INTO agent_limits (ts, session_id, provider, account, limit_type, window_minutes, pct, resets_at, status, config_dir)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id, limit_type, ts) DO NOTHING`);
  STMT.file ||= d.prepare(`INSERT INTO agent_files (path, provider, size, offset, mtime, state) VALUES (?,?,?,?,?,?)
    ON CONFLICT(path) DO UPDATE SET size = excluded.size, offset = excluded.offset, mtime = excluded.mtime, state = excluded.state`);
  STMT.known ||= d.prepare('SELECT size, offset, mtime, state FROM agent_files WHERE path = ?');
  STMT.hasAccount ||= d.prepare('SELECT 1 FROM agent_accounts WHERE account = ?');
  return STMT;
}

/** A reset time a provider gave, ms; a reading's reset that moved by under a minute is the same reset. */
const sameReset = (a, b) => (a == null && b == null) || (a != null && b != null && Math.abs(a - b) < 60_000);

/**
 * What a provider's reader hands out, written as it comes. Every record names
 * its session. Calls and readings are the account's signed into the home now,
 * unless the reader names the account the session was begun under and that
 * account has been seen signed in here - a raw id is never made into an
 * account of its own.
 *
 * A call is keyed by its session and its id in it, or by `uid` alone when the
 * reader has one that holds across files (a fork's copy of its parent's call).
 */
function emitter(home, account, out) {
  const provider = home.provider;
  const known = new Map();
  const whose = (id) => {
    if (!id) return account;
    const key = accountKey(provider, id);
    if (!known.has(key)) known.set(key, !!STMT.hasAccount.get(key));
    return known.get(key) ? key : account;
  };
  return {
    call(c) {
      if (!(c?.uid || c?.id) || !Number.isFinite(c.ts)) return;
      const t = {
        input: Math.max(0, c.input ?? 0), cached: Math.max(0, c.cached ?? 0), cacheWrite: Math.max(0, c.cacheWrite ?? 0),
        output: Math.max(0, c.output ?? 0), reasoning: Math.max(0, c.reasoning ?? 0),
      };
      if (t.input + t.cached + t.cacheWrite + t.output + t.reasoning <= 0) return;
      const context = c.context ?? t.input + t.cached + t.cacheWrite;
      const cost = agentCost(provider, c.model, {
        input_tokens: t.input, cached_tokens: t.cached, cache_write: t.cacheWrite, output_tokens: t.output, reasoning_tokens: t.reasoning,
      });
      const who = whose(c.account);
      const id = c.uid ? `${provider}:${c.uid}` : `${provider}:${c.sessionId ?? '?'}:${c.id}`;
      const r = STMT.call.run(id, provider, c.ts, c.sessionId ?? null, c.model ?? null,
        t.input, t.cached, t.cacheWrite, t.output, t.reasoning, context, cost, home.dir, who);
      if (r.changes) out.calls++;
      if (c.sessionId) STMT.session.run(c.sessionId, provider, c.ts, c.ts, null, null, c.model ?? null, null, null, home.dir, who);
    },
    limit(l) {
      if (!l?.sessionId || !l.type || !Number.isFinite(l.ts) || !Number.isFinite(l.pct)) return;
      const prev = STMT.lastLimit.get(l.sessionId, l.type);
      const status = l.status ?? 'reading';
      if (prev && Math.abs(prev.pct - l.pct) < 0.05 && sameReset(prev.resets_at, l.resetsAt ?? null) && status === 'reading') return;
      if (STMT.limit.run(l.ts, l.sessionId, provider, whose(l.account), l.type, l.windowMinutes ?? null, l.pct,
        l.resetsAt ?? null, status, home.dir).changes) out.limits++;
    },
    session(s) {
      if (!s?.id) return;
      const ts = Number.isFinite(s.ts) ? s.ts : null;
      STMT.session.run(s.id, provider, ts, ts, s.cwd ?? null, s.cwd ? path.basename(s.cwd) : null, s.model ?? null,
        s.version ?? null, s.title ?? null, home.dir, null);
    },
  };
}

const CHUNK = 1 << 20;

/**
 * A line's records: one, or - where a write was cut short and the next began
 * on the same line - each that parses whole.
 */
function parseLine(line) {
  try { return [JSON.parse(line)]; } catch { /* glued, or cut */ }
  const out = [];
  for (const part of line.split(/(?<=\})(?=\{")/)) {
    try { out.push(JSON.parse(part)); } catch { /* the cut one */ }
  }
  return out;
}

/** Read a JSONL file on from `from`, a complete line at a time. Returns the bytes consumed. */
async function readLines(file, from, size, onLine) {
  const fh = await fs.promises.open(file, 'r');
  let pos = from, carry = '';
  try {
    while (pos < size) {
      const buf = Buffer.alloc(Math.min(CHUNK, size - pos));
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const text = carry + buf.subarray(0, bytesRead).toString('utf8');
      const lines = text.split('\n');
      carry = lines.pop();
      tx(() => {
        for (const line of lines) {
          if (line.length < 2 || line[0] !== '{') continue;
          for (const v of parseLine(line)) onLine(v);
        }
      });
    }
  } finally {
    await fh.close();
  }
  // A line still being written is read again, whole, next time.
  return pos - Buffer.byteLength(carry, 'utf8');
}

// Agents that keep their sessions in a database of their own: one read-only
// handle each, opened again when the file is a new one (deleted and made again).
const handles = new Map();   // path -> { conn, ino }
function readOnly(file) {
  let ino;
  try { ino = fs.statSync(file).ino; } catch { return null; }
  const known = handles.get(file);
  if (known?.ino === ino) return known.conn;
  if (known) { handles.delete(file); try { known.conn.close(); } catch { /* gone */ } }
  let conn;
  try {
    conn = new DatabaseSync(file, { readOnly: true });
    conn.exec('PRAGMA busy_timeout = 2000');
  } catch { return null; }
  handles.set(file, { conn, ino });
  return conn;
}

/**
 * Read one session file from where it was left. Returns what it stored, or
 * null when nothing had changed. A JSONL file is read on from its offset (from
 * the start, as new, if it shrank); a JSON one whole; a database from the
 * cursor its provider keeps in the file's state.
 */
async function ingestFile(home, file, force = false) {
  const p = providerOf(home.provider);
  prepare();
  const prev = force ? null : STMT.known.get(file.path);
  if (prev && prev.size === file.size && prev.mtime === file.mtime) return null;
  const out = { calls: 0, limits: 0 };
  const account = homeAccount(home);
  const emit = emitter(home, account, out);
  const format = p.formatOf?.(file.path) ?? p.format;
  const fresh = !prev || (format === 'jsonl' && file.size < prev.size);
  let st = {};
  if (!fresh) { try { st = JSON.parse(prev.state ?? '{}') ?? {}; } catch { st = {}; } }
  st.file = file.path;
  let consumed = file.size;
  if (format === 'jsonl') {
    consumed = await readLines(file.path, fresh ? 0 : prev.offset, file.size, (v) => p.read(v, st, emit));
  } else if (format === 'sqlite') {
    const h = readOnly(file.path);
    if (!h) return null;
    try { tx(() => p.read(h, st, emit)); } catch { handles.delete(file.path); try { h.close(); } catch { /* gone */ } return null; }
  } else {
    let doc;
    try { doc = JSON.parse(await fs.promises.readFile(file.path, 'utf8')); } catch { return null; }   // caught mid-write: next time
    tx(() => p.read(doc, st, emit));
  }
  delete st.file;
  STMT.file.run(file.path, home.provider, file.size, consumed, file.mtime, JSON.stringify(st));
  return out;
}

const statOf = (file) => {
  try { const s = fs.statSync(file); return s.isFile() ? { path: file, size: s.size, mtime: Math.floor(s.mtimeMs) } : null; } catch { return null; }
};

/**
 * Read every agent session file there is, or only `paths` (the watcher's).
 * Returns how many files were read and calls stored.
 */
export async function ingestAgents({ paths = null, force = false } = {}) {
  const homes = agentHomes(paths == null);
  for (const h of homes) observeHome(h);
  let scanned = 0, calls = 0, limits = 0;
  const work = [];
  if (paths == null) {
    for (const h of homes) {
      let files = [];
      try { files = providerOf(h.provider).files(h); } catch { continue; }
      for (const f of files) work.push([h, f]);
    }
  } else {
    const seen = new Set();
    for (const p of new Set(paths)) {
      // A home's own reader says what is its: some agents write their sessions outside their home.
      const h = homes.find((x) => providerOf(x.provider).owns(x, p));
      if (!h) continue;
      const prov = providerOf(h.provider);
      // A database written through its -wal is read as the database.
      const file = prov.fileFor?.(h, p) ?? p;
      if (seen.has(file)) continue;
      seen.add(file);
      const f = prov.stat?.(file) ?? statOf(file);
      if (f) work.push([h, f]);
    }
  }
  for (const [h, f] of work) {
    let r = null;
    try { r = await ingestFile(h, f, force); } catch { /* a file that cannot be read now is tried again next time */ }
    if (!r) continue;
    scanned++; calls += r.calls; limits += r.limits;
  }
  if (calls || limits) changed();
  return { scanned, calls, limits, homes: homes.length };
}

/** Whether a changed path is one of an agent's session files. */
export function isAgentPath(p) {
  return agentHomes().some((h) => providerOf(h.provider).owns(h, p));
}

/** What the watcher watches for agents' writes. */
export function agentWatchTargets() {
  return agentHomes().flatMap((h) => {
    try { return providerOf(h.provider).watch(h); } catch { return []; }
  });
}

/**
 * Calls stored before the price table last changed, priced again by it. Once
 * each time it changes, as Claude's are (db.js).
 */
export function repriceAgents() {
  const d = db();
  if (d.prepare("SELECT value FROM meta WHERE key = 'agent_pricing'").get()?.value === AGENT_PRICING_ID) return;
  tx(() => {
    const set = d.prepare('UPDATE agent_calls SET cost_usd = ? WHERE call_id = ?');
    for (const r of d.prepare('SELECT * FROM agent_calls').iterate()) set.run(agentCost(r.provider, r.model, r), r.call_id);
    d.prepare(`INSERT INTO meta (key, value) VALUES ('agent_pricing', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(AGENT_PRICING_ID);
  });
  changed();
}

/* --- running sessions --------------------------------------------------------- */

const PROC = () => process.env.CLAUDE_TRACKER_PROC || '/proc';
const MAC = () => (process.env.CLAUDE_TRACKER_PLATFORM || process.platform) === 'darwin';
const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const run = (cmd, args) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 << 20 }); } catch { return null; }
};

// Names a process can go by and still be an agent: the agent's own binary, or the
// interpreter running its script. Anything else is not read any further.
const MAYBE = /^(?:codex|gemini|qwen|\.?opencode|copilot|goosed?$|kimi|node|nodejs|MainThread|bun)/;

/**
 * Every process that might be an agent's, with what tells: name, command line,
 * parent, start, working directory and - on Linux - environment and open files,
 * read only for the ones that turn out to be agents.
 */
function candidates() {
  const out = [];
  if (MAC()) {
    const text = run('ps', ['-axww', '-o', 'pid=,ppid=,lstart=,comm=,args=']) ?? '';
    for (const line of text.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(\S+)\s+(.*)$/.exec(line);
      if (!m) continue;
      const comm = path.basename(m[4]).slice(0, 40);
      if (!MAYBE.test(comm)) continue;
      const pid = Number(m[1]);
      out.push({ pid, ppid: Number(m[2]), comm, argv: m[5].split(' ').filter(Boolean), startMs: Date.parse(m[3]) || null,
        cwd: () => /^n(.+)$/m.exec(run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']) ?? '')?.[1] ?? null,
        env: () => ({}),
        files: () => (run('lsof', ['-p', String(pid), '-Fn']) ?? '').split('\n').filter((l) => l.startsWith('n/')).map((l) => l.slice(1)) });
    }
    return out;
  }
  let pids = [];
  try { pids = fs.readdirSync(PROC()).filter((n) => /^\d+$/.test(n)); } catch { return out; }
  const boot = bootMs();
  const uid = process.getuid?.();
  for (const n of pids) {
    const stat = readText(`${PROC()}/${n}/stat`);
    if (!stat) continue;
    const close = stat.lastIndexOf(')');
    const comm = stat.slice(stat.indexOf('(') + 1, close);
    if (!MAYBE.test(comm)) continue;
    const r = stat.slice(close + 2).split(' ');
    if (r[0] === 'Z' || r[0] === 'X') continue;
    const pid = Number(n);
    try { if (uid != null && fs.statSync(`${PROC()}/${n}`).uid !== uid) continue; } catch { continue; }
    const argv = (readText(`${PROC()}/${n}/cmdline`) ?? '').split('\0').filter(Boolean);
    out.push({
      pid, ppid: Number(r[1]), comm, argv, startMs: boot != null ? boot + (Number(r[19]) / 100) * 1000 : null,
      cwd: () => { try { return fs.readlinkSync(`${PROC()}/${n}/cwd`); } catch { return null; } },
      env: () => Object.fromEntries((readText(`${PROC()}/${n}/environ`) ?? '').split('\0').filter(Boolean)
        .map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)])),
      files: () => {
        let fds = [];
        try { fds = fs.readdirSync(`${PROC()}/${n}/fd`); } catch { return []; }
        return fds.map((fd) => { try { return fs.readlinkSync(`${PROC()}/${n}/fd/${fd}`); } catch { return null; } }).filter(Boolean);
      },
    });
  }
  return out;
}

let bootAt;
function bootMs() {
  if (bootAt !== undefined) return bootAt;
  const up = Number((readText(`${PROC()}/uptime`) ?? '').split(' ')[0]);
  bootAt = Number.isFinite(up) && up > 0 ? Date.now() - up * 1000 : null;
  return bootAt;
}

/**
 * Memoized: running sessions are asked for on every push, several times a
 * second, and reading every process costs 20-40 ms on a busy machine. An agent
 * started shows within ten seconds; what each is doing is read fresh each time.
 */
let runningMemo = null;
const RUNNING_MS = 10_000;

/**
 * The agents' sessions running on this machine: one per agent process (its
 * outermost, when an agent runs as a launcher and the agent under it), with
 * the session file it writes when that can be told.
 */
function runningProcesses(now = Date.now()) {
  if (runningMemo && now - runningMemo.at < RUNNING_MS) return runningMemo.list;
  const procs = candidates();
  const homes = agentHomes();
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const found = new Map();
  for (const p of procs) {
    for (const prov of PROVIDERS) {
      if (prov.isProcess(p)) { found.set(p.pid, { p, prov }); break; }
    }
  }
  const list = [];
  for (const { p, prov } of found.values()) {
    // A launcher's child is the same session: only the outermost counts.
    if (found.get(p.ppid)?.prov === prov) continue;
    let inner = p;
    for (const q of found.values()) if (q.prov === prov && q.p.ppid === p.pid) inner = q.p;
    const cwd = p.cwd() ?? inner.cwd();
    let home = null, file = null, sessionId = null;
    try {
      ({ home, file, sessionId } = prov.sessionOf(inner, homes.filter((h) => h.provider === prov.id), { cwd, byPid, db: readOnly }) ?? {});
    } catch { /* not told */ }
    list.push({ provider: prov.id, pid: p.pid, pids: [...new Set([p.pid, inner.pid])], cwd, startMs: p.startMs, home, file,
      sessionId: sessionId ?? null, argv: inner.argv });
  }
  runningMemo = { at: now, list };
  return list;
}

/** The session a file holds, as reading it left it. */
function fileState(file) {
  if (!file) return null;
  const r = db().prepare('SELECT state FROM agent_files WHERE path = ?').get(file);
  try { return r?.state ? JSON.parse(r.state) : null; } catch { return null; }
}

/** An account's name for people; one an agent names no one by goes by its home. */
function accountLabelOf(row) {
  const name = row?.label ?? row?.email ?? row?.name ?? (row?.account ? row.account.replace(/^[^:]+:/, '').slice(0, 12) : null);
  return name && row.config_dir && !row.label && name === providerLabel(row.provider) ? tildify(row.config_dir) : name;
}

/**
 * Agent sessions running on this machine now, shaped as Claude's running
 * sessions are (api.js), with `provider` saying whose they are.
 */
export function agentRunning(now = Date.now()) {
  const d = db();
  const lastCall = d.prepare(`SELECT ts, model, account FROM agent_calls WHERE session_id = ? ORDER BY ts DESC LIMIT 1`);
  // What the session's own prompt last held: a subagent's calls say 0.
  const lastContext = d.prepare(`SELECT ts, model, context_tokens FROM agent_calls WHERE session_id = ? AND context_tokens > 0 ORDER BY ts DESC LIMIT 1`);
  const recent = d.prepare('SELECT COUNT(*) calls, COALESCE(SUM(cost_usd), 0) cost FROM agent_calls WHERE session_id = ? AND ts >= ?');
  const sess = d.prepare('SELECT * FROM agent_sessions WHERE session_id = ?');
  const acct = d.prepare('SELECT * FROM agent_accounts WHERE account = ?');
  const out = [];
  for (const r of runningProcesses(now)) {
    const prov = providerOf(r.provider);
    const st = fileState(r.file);
    const sid = r.sessionId ?? st?.sessionId ?? null;
    const s = sid ? sess.get(sid) : null;
    const call = sid ? lastCall.get(sid) : null;
    const ctx = sid ? lastContext.get(sid) : null;
    const key = call?.account ?? (r.home ? signedIn.get(r.home.dir)?.key ?? homeAccount(r.home) : null);
    const a = key ? acct.get(key) : null;
    const written = r.file ? (prov.stat?.(r.file) ?? statOf(r.file))?.mtime ?? null : null;
    const rc = sid ? recent.get(sid, now - 5 * 60_000) : { calls: 0, cost: 0 };
    // The session's own model, not a subagent's that answered last.
    const model = ctx?.model ?? call?.model ?? s?.model ?? st?.model ?? null;
    const window = st?.contextWindow ?? agentContextWindow(r.provider, model);
    out.push({
      provider: r.provider, providerLabel: prov.label,
      sessionId: sid ?? `pid:${r.pid}`, pid: r.pid, pids: r.pids, cwd: st?.cwd ?? s?.cwd ?? r.cwd,
      name: s?.title ?? path.basename(st?.cwd ?? s?.cwd ?? r.cwd ?? '') ?? null,
      status: prov.status?.(st, { written, now }) ?? (written && now - written < 15_000 ? 'busy' : 'idle'),
      background: false, startedAt: r.startMs, lastCallAt: call?.ts ?? null,
      lastActivityAt: Math.max(written ?? 0, call?.ts ?? 0) || null,
      profile: r.home?.name ?? null, profileDir: r.home?.dir ?? null,
      accountKey: key, account: accountLabelOf(a) ?? (key ? key.replace(/^[^:]+:/, '') : null), plan: a?.plan ?? null,
      model, modelLabel: model ? agentModelLabel(r.provider, model) : null,
      recent: { calls: rc.calls, cost: rc.cost, perHour: rc.cost * 12 },
      context: ctx ? {
        tokens: ctx.context_tokens, at: ctx.ts, model, compactAt: window,
        perTurn: agentCost(r.provider, model, { cached_tokens: ctx.context_tokens }),
      } : null,
      machine: null,
    });
  }
  return out.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
}

/** This machine's running agent sessions and every synced machine's, as each last said. */
export function agentLive(now = Date.now()) {
  const out = agentRunning(now);
  for (const m of remoteMachines(now)) for (const s of m.otherAgents ?? []) out.push({ ...s, machine: m.name });
  return out.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
}

/** Running agent sessions as the machine sampler wants them: by process, so their trees count as theirs. */
export function agentSessionsForSampler(now = Date.now()) {
  return agentRunning(now).map((s) => ({ sessionId: s.sessionId, pid: s.pid, cwd: s.cwd, workDir: s.cwd,
    name: s.name ? `${s.name} (${s.providerLabel})` : s.providerLabel, status: s.status, provider: s.provider }));
}

/* --- for the dashboards ------------------------------------------------------- */

// Every view below is worked out at most once per change and per few seconds.
let rev = 0;
const views = new Map();
function changed() { rev++; views.clear(); }
function memo(key, ms, fn) {
  const v = views.get(key);
  const now = Date.now();
  if (v && v.rev === rev && now - v.at < ms) return v.value;
  const value = fn();
  views.set(key, { rev, at: now, value });
  return value;
}
/** Rows arrived from another machine. */
export const agentsChanged = changed;

const LIMIT_LABEL = (type, minutes) => {
  if (minutes === 300) return 'Session (5h)';
  if (minutes === 10080) return 'Weekly (7d)';
  if (minutes === 1440) return 'Daily';
  if (minutes) return minutes % 1440 === 0 ? `${minutes / 1440}-day` : minutes % 60 === 0 ? `${minutes / 60}h window` : `${minutes}m window`;
  return type;
};

/** Each account's latest word on each of its limits. */
function accountLimits(account, now) {
  const rows = db().prepare(`SELECT l.* FROM agent_limits l
    JOIN (SELECT limit_type, MAX(ts) ts FROM agent_limits WHERE account IS ? GROUP BY limit_type) m
      ON m.limit_type = l.limit_type AND m.ts = l.ts WHERE l.account IS ?`).all(account, account);
  const seen = new Set();
  const out = [];
  for (const r of rows.sort((a, b) => (a.window_minutes ?? 0) - (b.window_minutes ?? 0))) {
    if (seen.has(r.limit_type)) continue;
    seen.add(r.limit_type);
    // A window whose time is up reads empty: the next request opens a fresh one.
    const lapsed = r.resets_at != null && r.resets_at <= now;
    const pct = lapsed ? 0 : r.pct;
    out.push({
      type: r.limit_type, label: LIMIT_LABEL(r.limit_type, r.window_minutes), windowMinutes: r.window_minutes,
      percent: Math.min(100, pct), percentRaw: pct, blocked: !lapsed && (r.status === 'refused' || r.pct >= 100),
      active: !lapsed && r.resets_at != null, end: lapsed ? null : r.resets_at,
      resetsInMs: !lapsed && r.resets_at != null ? Math.max(0, r.resets_at - now) : null,
      confidence: lapsed ? 'lapsed' : 'exact', exactAt: r.ts,
    });
  }
  return out;
}

/** When an account can take a request again: now, or when its last full window resets. */
function availabilityOf(limits) {
  const full = limits.filter((l) => l.blocked && l.end);
  if (!full.length) return { now: true, at: null, sure: true };
  const last = full.reduce((a, b) => (b.end > a.end ? b : a));
  return { now: false, at: last.end, limit: last.type, sure: true };
}

/**
 * Every agent account, with its limits as the agent last reported them and what
 * it has used at API prices; agents found on this machine; and spend per
 * agent over the last day and week. Calls whose account is unknown are counted
 * under their agent.
 */
export function agentOverview(now = Date.now()) {
  return memo('overview', 2000, () => {
    const d = db();
    const day = now - 86400e3, week = now - 7 * 86400e3;
    const totals = new Map(d.prepare(`SELECT account, COUNT(*) n, SUM(cost_usd) c,
        SUM(CASE WHEN ts >= ? THEN cost_usd ELSE 0 END) day, SUM(CASE WHEN ts >= ? THEN cost_usd ELSE 0 END) week,
        COUNT(DISTINCT session_id) s, MAX(ts) last
      FROM agent_calls GROUP BY account`).all(day, week).map((r) => [r.account, r]));
    const accounts = d.prepare('SELECT * FROM agent_accounts').all().map((a) => {
      const t = totals.get(a.account) ?? { n: 0, c: 0, day: 0, week: 0, s: 0, last: null };
      const limits = accountLimits(a.account, now);
      return {
        provider: a.provider, providerLabel: providerLabel(a.provider), account: a.account,
        reportsLimits: !!providerOf(a.provider)?.reportsLimits,
        label: accountLabelOf(a), email: a.email, plan: a.plan,
        home: a.config_dir ? tildify(a.config_dir) : null, machine: machineNameOf(a.config_dir),
        lastSeen: a.last_seen, lastUsed: t.last,
        totalCost: t.c ?? 0, totalEvents: t.n, dayCost: t.day ?? 0, weekCost: t.week ?? 0, sessions: t.s,
        limits, available: availabilityOf(limits),
      };
    }).sort((a, b) => (b.lastUsed ?? b.lastSeen ?? 0) - (a.lastUsed ?? a.lastSeen ?? 0));
    const unknown = d.prepare(`SELECT provider, COUNT(*) n, SUM(cost_usd) c FROM agent_calls WHERE account IS NULL GROUP BY provider`).all()
      .map((r) => ({ provider: r.provider, providerLabel: providerLabel(r.provider), events: r.n, cost: r.c ?? 0 }));
    const byProvider = d.prepare(`SELECT provider, COUNT(*) n, SUM(cost_usd) c,
        SUM(CASE WHEN ts >= ? THEN cost_usd ELSE 0 END) day, SUM(CASE WHEN ts >= ? THEN cost_usd ELSE 0 END) week
      FROM agent_calls GROUP BY provider`).all(day, week);
    const homes = agentHomes();
    const providers = PROVIDERS.map((p) => {
      const t = byProvider.find((r) => r.provider === p.id);
      return {
        id: p.id, label: p.label, vendor: p.vendor,
        homes: homes.filter((h) => h.provider === p.id).map((h) => tildify(h.dir)),
        events: t?.n ?? 0, cost: t?.c ?? 0, dayCost: t?.day ?? 0, weekCost: t?.week ?? 0,
      };
    }).filter((p) => p.homes.length || p.events);
    return { now, providers, accounts, unattributed: unknown };
  });
}

/** Spend per day and agent, for the daily chart. */
export function agentHistory(days = 30) {
  return memo(`history:${days}`, 10_000, () => {
    const since = Date.now() - days * 86400e3;
    const rows = db().prepare(`SELECT ts, provider, cost_usd c FROM agent_calls WHERE ts >= ?`).all(since);
    const by = new Map();
    for (const r of rows) {
      const day = new Date(r.ts); day.setHours(0, 0, 0, 0);
      const k = `${day.getTime()}|${r.provider}`;
      const v = by.get(k) ?? { day: day.getTime(), provider: r.provider, cost: 0, events: 0 };
      v.cost += r.c; v.events++;
      by.set(k, v);
    }
    return [...by.values()].sort((a, b) => a.day - b.day);
  });
}

/** Per-model totals over the trailing `days`, every agent's, shaped as Claude's model split. */
export function agentModels(days = 30) {
  return memo(`models:${days}`, 10_000, () => db().prepare(`SELECT provider, model, COUNT(*) events, SUM(cost_usd) cost,
      SUM(input_tokens) input, SUM(output_tokens) output, SUM(reasoning_tokens) thinking, SUM(cache_write) cache_write,
      SUM(cached_tokens) cache_read
    FROM agent_calls WHERE ts >= ? GROUP BY provider, model ORDER BY cost DESC`).all(Date.now() - days * 86400e3)
    .map((r) => ({ ...r, label: agentModelLabel(r.provider, r.model), providerLabel: providerLabel(r.provider) })));
}

/** Recent agent sessions with their cost, newest first. */
export function agentSessions(limit = 40) {
  return memo(`sessions:${limit}`, 5000, () => db().prepare(`SELECT s.*, COALESCE(SUM(c.cost_usd), 0) cost, COUNT(c.call_id) events
      FROM agent_sessions s LEFT JOIN agent_calls c ON c.session_id = s.session_id
      GROUP BY s.session_id ORDER BY s.last_ts DESC LIMIT ?`).all(limit)
    .map((s) => ({ ...s, providerLabel: providerLabel(s.provider), machine: machineNameOf(s.config_dir) })));
}

/** Name another agent's account, found by the start of its key ("codex:…") or its email. Returns its key. */
export function setAgentLabel(prefix, label) {
  const row = db().prepare(`SELECT account FROM agent_accounts WHERE account LIKE ? || '%' OR LOWER(email) LIKE LOWER(?) || '%'
    ORDER BY last_seen DESC LIMIT 1`).get(prefix, prefix);
  if (!row) return null;
  db().prepare('UPDATE agent_accounts SET label = ? WHERE account = ?').run(label || null, row.account);
  changed();
  return row.account;
}

/** What this machine tells others of its running agent sessions: known fields only. */
export function agentState(now = Date.now()) {
  return agentRunning(now).map((s) => ({
    provider: s.provider, providerLabel: s.providerLabel, sessionId: s.sessionId, cwd: s.cwd, name: s.name, status: s.status,
    lastActivityAt: s.lastActivityAt, startedAt: s.startedAt, profile: s.profile, accountKey: s.accountKey, account: s.account,
    plan: s.plan, model: s.model, modelLabel: s.modelLabel, recent: s.recent, context: s.context,
  }));
}

