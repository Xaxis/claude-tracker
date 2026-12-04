import fs from 'node:fs';
import path from 'node:path';
import { readJson, readText, isDir, ms, home, statFile, runs } from './util.js';

/**
 * Google's Gemini CLI. Home: ~/.gemini, or $GEMINI_CLI_HOME/.gemini (the
 * variable moves the home directory, not the folder in it). Each project has a
 * folder in tmp/, named for it ("webapp", "webapp-1"; older ones the sha256 of
 * its path), holding `.project_root` with the path it stands for. Sessions are
 * in its chats/:
 *
 *   session-<YYYY-MM-DDTHH-MM>-<id8>.jsonl     a session, appended as it goes
 *   <parent session id>/<agent id>.jsonl       a subagent's calls, counted to its parent
 *   session-....json                            from before April 2026: one JSON document
 *
 * A JSONL session's lines: a first line naming the session (sessionId,
 * projectHash, startTime); messages, each with an id; {"$set": {...}} updates
 * (a resumed session's id, its summary); and $patch / $rewindTo edits, which
 * change what the model sees next, not what was billed. A message is appended
 * again whole each time it changes - its tool calls scheduled, then done - so
 * the same id comes two to four times: the last one stands.
 *
 * A call is a `gemini` message with `tokens`: input (the whole prompt, cached
 * included), cached, output, thoughts (billed as output, not in it) and tool
 * (prompt tokens of tool use, not in input). Calls Gemini CLI makes for itself
 * - choosing a model, compressing history - are not recorded anywhere but its
 * telemetry, which is off by default, so a session's spend reads a little low.
 *
 * No quota is written down: what is left of a day's requests lives only in the
 * running process. So a Gemini account shows its use and no bar.
 */

const DIR = '.gemini';
const ENV_HOME = 'GEMINI_CLI_HOME';

/** Busy while the model has a prompt to answer or tools are running. */
const PENDING = new Set(['validating', 'scheduled', 'executing', 'awaiting_approval']);

/** Gemini's own folder under a home directory. */
const under = (h) => path.join(h, DIR);

/** Where a project's chats are: the tmp/ folder whose .project_root is `cwd`. */
function chatsFor(base, cwd) {
  if (!cwd) return null;
  const tmp = path.join(base, 'tmp');
  const named = readJson(path.join(base, 'projects.json'))?.projects?.[cwd];
  if (named && isDir(path.join(tmp, named, 'chats'))) return path.join(tmp, named, 'chats');
  let slugs = [];
  try { slugs = fs.readdirSync(tmp); } catch { return null; }
  for (const s of slugs) {
    if ((readText(path.join(tmp, s, '.project_root')) ?? '').trim() === cwd) return path.join(tmp, s, 'chats');
  }
  return null;
}

/** The working directory a chats/ folder stands for. */
function cwdOf(chatsDir) {
  const root = path.dirname(chatsDir);
  const told = (readText(path.join(root, '.project_root')) ?? '').trim();
  if (told) return told;
  const base = path.dirname(path.dirname(root));
  const slug = path.basename(root);
  const reg = readJson(path.join(base, 'projects.json'))?.projects ?? {};
  return Object.keys(reg).find((k) => reg[k] === slug) ?? null;
}

/** The chats/ folder a session file is in, for a subagent's file its parent's. */
function chatsDirOf(file) {
  const d = path.dirname(file);
  return path.basename(d) === 'chats' ? d : path.dirname(d);
}

/** One message: a call if it carries tokens. */
function message(m, st, emit) {
  st.lastType = m.type;
  st.lastAt = ms(m.timestamp) ?? st.lastAt;
  if (m.type !== 'gemini') return;
  st.pending = Array.isArray(m.toolCalls) && m.toolCalls.some((t) => PENDING.has(t?.status));
  if (m.model) st.model = m.model;
  const t = m.tokens;
  if (!t || typeof t !== 'object') return;
  const prompt = Math.max(0, Number(t.input) || 0), cached = Math.min(prompt, Math.max(0, Number(t.cached) || 0));
  const tool = Math.max(0, Number(t.tool) || 0);
  emit.call({
    id: m.id, ts: ms(m.timestamp), sessionId: st.sessionId, model: m.model ?? st.model ?? null,
    input: prompt - cached + tool, cached, output: Math.max(0, Number(t.output) || 0), reasoning: Math.max(0, Number(t.thoughts) || 0),
    // A subagent's prompt is not the session's context.
    context: st.subagent ? 0 : prompt + tool,
  });
}

/**
 * A session begins, or is named again. A subagent's file, in a folder named for
 * the session that ran it, counts toward that session: its own id and its
 * summary (the answer it gave) are not a session of their own.
 */
function start(st, sessionId, at, emit) {
  if (path.basename(path.dirname(st.file)) !== 'chats') {
    st.subagent = true;
    sessionId = path.basename(path.dirname(st.file));
  }
  st.sessionId = sessionId;
  st.cwd ??= cwdOf(chatsDirOf(st.file));
  emit.session({ id: sessionId, ts: at, cwd: st.cwd });
}

export default {
  id: 'gemini', label: 'Gemini CLI', vendor: 'Google',
  formatOf: (file) => (file.endsWith('.jsonl') ? 'jsonl' : 'json'),

  homes() {
    const out = [];
    const env = process.env[ENV_HOME];
    const seen = new Set();
    for (const h of [env, home()].filter(Boolean)) {
      const d = under(path.resolve(h));
      if (seen.has(d)) continue;
      seen.add(d);
      if (isDir(path.join(d, 'tmp')) || fs.existsSync(path.join(d, 'settings.json'))) out.push({ dir: d, name: path.basename(d), isDefault: !env || h !== env });
    }
    // macOS's sandbox keeps Gemini CLI's state under ~/.cache instead.
    const cached = path.join(home(), '.cache', DIR);
    if (!seen.has(cached) && isDir(path.join(cached, 'tmp'))) out.push({ dir: cached, name: `${DIR} (sandbox)`, isDefault: false });
    return out;
  },

  files(h) {
    const out = [];
    let slugs = [];
    try { slugs = fs.readdirSync(path.join(h.dir, 'tmp')); } catch { return out; }
        for (const s of slugs) {
      const chats = path.join(h.dir, 'tmp', s, 'chats');
      let names = [];
      try { names = fs.readdirSync(chats, { withFileTypes: true }); } catch { continue; }
      const jsonl = new Set(names.filter((n) => n.name.endsWith('.jsonl')).map((n) => n.name.slice(0, -6)));
      for (const n of names) {
        const full = path.join(chats, n.name);
        if (n.isDirectory()) {
          // A subagent's calls, under its parent session's id.
          let subs = [];
          try { subs = fs.readdirSync(full); } catch { continue; }
          for (const x of subs) if (x.endsWith('.jsonl')) { const f = statFile(path.join(full, x)); if (f) out.push(f); }
        } else if (n.name.startsWith('session-') && (n.name.endsWith('.jsonl')
          // A resumed old session is copied to JSONL beside its JSON: read only the copy.
          || (n.name.endsWith('.json') && !jsonl.has(n.name.slice(0, -5))))) {
          const f = statFile(full);
          if (f) out.push(f);
        }
      }
    }
    return out;
  },

  owns(h, file) {
    const rel = path.relative(path.join(h.dir, 'tmp'), file).split(path.sep);
    if (rel[0] === '..' || rel.length < 3 || rel[1] !== 'chats') return false;
    return (rel.length === 3 && /^session-.*\.jsonl?$/.test(rel[2])) || (rel.length === 4 && rel[3].endsWith('.jsonl'));
  },

  watch: (h) => [{ dir: path.join(h.dir, 'tmp'), recursive: true }],

  read(v, st, emit) {
    if (!v || typeof v !== 'object') return;
    // A whole document, from before JSONL.
    if (Array.isArray(v.messages) && typeof v.sessionId === 'string') {
      start(st, v.sessionId, ms(v.startTime), emit);
      if (v.summary && !st.subagent) emit.session({ id: st.sessionId, title: String(v.summary).slice(0, 200) });
      for (const m of v.messages) if (m && typeof m.id === 'string') message(m, st, emit);
      return;
    }
    if (typeof v.$rewindTo === 'string' || (v.$patch && typeof v.$patch === 'object')) return;
    if (typeof v.id === 'string') { if (st.sessionId) message(v, st, emit); return; }
    if (v.$set && typeof v.$set === 'object') {
      // Resuming a session names it again; its summary is its title.
      if (typeof v.$set.sessionId === 'string' && v.$set.sessionId !== st.sessionId && !st.subagent) start(st, v.$set.sessionId, ms(v.$set.lastUpdated), emit);
      if (typeof v.$set.summary === 'string' && st.sessionId && !st.subagent) emit.session({ id: st.sessionId, title: v.$set.summary.slice(0, 200) });
      return;
    }
    if (typeof v.sessionId === 'string' && typeof v.projectHash === 'string') {
      start(st, v.sessionId, ms(v.startTime), emit);
      if (typeof v.summary === 'string' && !st.subagent) emit.session({ id: st.sessionId, title: v.summary.slice(0, 200) });
    }
  },

  /**
   * Who is signed in: the Google account it last fetched, when it signs in
   * with Google; an API key or Vertex otherwise, which name no one.
   */
  account(h) {
    const settings = readJson(path.join(h.dir, 'settings.json')) ?? {};
    const type = settings.security?.auth?.selectedType ?? settings.selectedAuthType ?? null;
    if (type === 'gemini-api-key' || type === 'openai') return { id: `api-key@${h.dir}`, name: 'API key', plan: 'API key' };
    if (type === 'vertex-ai') return { id: `vertex@${h.dir}`, name: 'Vertex AI', plan: 'Vertex AI' };
    const active = readJson(path.join(h.dir, 'google_accounts.json'))?.active;
    if (typeof active === 'string' && active.includes('@')) return { id: active.toLowerCase(), email: active, plan: type === 'oauth-personal' || !type ? 'Google account' : type };
    return null;
  },

  isProcess: (p) => p.comm === 'gemini' || runs(p, /@google\/gemini-cli|gemini-cli\/|(?:^|\/)gemini(?:\.js)?$/),

  /**
   * The session a running process writes: in its project's chats/, the one
   * named on its command line, else the newest begun or written since it
   * started. A process that has said nothing yet has none.
   */
  sessionOf(p, homes, { cwd }) {
    const env = p.env?.() ?? {};
    const base = env[ENV_HOME] ? under(env[ENV_HOME]) : under(home());
    const h = homes.find((x) => x.dir === base) ?? homes[0] ?? null;
    const chats = h && chatsFor(h.dir, cwd);
    if (!chats) return { home: h, file: null };
    let names = [];
    try { names = fs.readdirSync(chats).filter((n) => /^session-.*\.jsonl?$/.test(n)); } catch { return { home: h, file: null }; }
    const named = p.argv.find((a, i) => /^(?:--resume|-r|--session-id)$/.test(p.argv[i - 1] ?? '') && /^[0-9a-f-]{8,}$/i.test(a));
    if (named) {
      const hit = names.find((n) => n.includes(`-${named.slice(0, 8)}.`));
      if (hit) return { home: h, file: path.join(chats, hit) };
    }
    const since = (p.startMs ?? 0) - 10_000;
    const recent = names.map((n) => { try { return { f: path.join(chats, n), m: fs.statSync(path.join(chats, n)).mtimeMs }; } catch { return null; } })
      .filter((x) => x && x.m >= since).sort((a, b) => b.m - a.m);
    return { home: h, file: recent[0]?.f ?? null };
  },

  /** Busy from a prompt until the model answers with no tool still running; a turn left mid-way goes quiet after ten minutes. */
  status(st, { written, now }) {
    if (!st) return written && now - written < 5000 ? 'busy' : 'idle';
    return (st.lastType === 'user' || st.pending) && written && now - written < 10 * 60_000 ? 'busy' : 'idle';
  },
};
