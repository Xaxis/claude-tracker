import fs from 'node:fs';
import path from 'node:path';
import { readJson, isDir, ms, home, statFile, runs, claims } from './util.js';

/**
 * Alibaba's Qwen Code. It began as a fork of Gemini CLI, but now keeps its
 * sessions much as Claude Code does.
 *
 * The config home is $QWEN_HOME, else ~/.qwen. What it writes as it runs goes
 * under its runtime folder: $QWEN_RUNTIME_DIR, else the settings'
 * advanced.runtimeOutputDir, else the config home.
 *
 *   projects/<cwd, each other character a dash>/chats/<session id>.jsonl    a session
 *   projects/.../chats/archive/<session id>.jsonl                          one archived
 *   usage/token-usage-YYYY-MM.jsonl     one line per API response, side queries too
 *
 * Every line of a session is one record, with its session id, folder and
 * time. Each API response is a `system` record of subtype ui_telemetry, event
 * qwen-code.api_response: the main agent's and its subagents' alike. /branch
 * and --fork-session copy the parent's records into a new file, each stamped
 * `forkedFrom`. Those were the parent's calls, so they are skipped.
 *
 * The ledger holds the same calls, and those a session does not record
 * (titles, suggestions), but no folder. Both are read. A call is keyed by
 * its execution id, which both carry, so it is counted once.
 *
 * Output counts the reasoning for the OpenAI-style sign-ins (an API key, Qwen
 * OAuth, a Qwen subscription), not for Gemini's. Cached is part of input.
 * Cache writes are not recorded.
 *
 * No quota is written down, and no file says who is signed in, only how.
 */

/** A folder's name under projects/: every character but a letter or digit a dash. */
const sanitize = (cwd) => String(cwd).replace(/[^a-zA-Z0-9]/g, '-');
const expand = (p) => path.resolve(String(p).replace(/^~(?=$|[\\/])/, home()));

/** Where a home's sessions and ledger are written. */
function runtimeOf(dir) {
  if (process.env.QWEN_RUNTIME_DIR) return expand(process.env.QWEN_RUNTIME_DIR);
  // A relative one is per project: not one place to read.
  const set = readJson(path.join(dir, 'settings.json'))?.advanced?.runtimeOutputDir;
  return typeof set === 'string' && (path.isAbsolute(set) || /^~(?=$|[\\/])/.test(set)) ? expand(set) : dir;
}

/**
 * One response's tokens, as the tracker counts them. Whether output holds the
 * reasoning goes by the sign-in, unless the total tells.
 */
function tokens({ input, output, cached, thoughts, total }, auth) {
  const i = Math.max(0, Number(input) || 0), o = Math.max(0, Number(output) || 0);
  const c = Math.min(i, Math.max(0, Number(cached) || 0)), r = Math.max(0, Number(thoughts) || 0);
  let inside = !/^(?:gemini|vertex-ai)$/.test(auth ?? '');
  const extra = Number(total) - i;
  if (r && Number(total) > 0) inside = extra === o + r ? false : extra === o ? true : inside;
  return { input: i - c, cached: c, output: inside ? Math.max(0, o - r) : o, reasoning: r, context: i };
}

function read(v, st, emit) {
  if (!v || typeof v !== 'object') return;
  // The ledger: one line per API response, any session's.
  if ('inputTokens' in v && typeof v.sessionId === 'string') {
    const key = v.executionId ?? v.id;
    if (!key) return;
    const t = tokens({ input: v.inputTokens, output: v.outputTokens, cached: v.cachedTokens, thoughts: v.thoughtsTokens,
      total: v.totalTokens }, v.authType);
    // A subagent's prompt is not the session's context.
    if (v.source && v.source !== 'main') t.context = 0;
    emit.call({ uid: `x:${key}`, ts: ms(v.timestamp), sessionId: v.sessionId, model: v.model ?? null, ...t });
    return;
  }
  if (typeof v.sessionId !== 'string' || typeof v.type !== 'string' || v.forkedFrom) return;
  const at = ms(v.timestamp);
  if (v.sessionId !== st.sessionId || (v.cwd && v.cwd !== st.cwd)) {
    st.sessionId = v.sessionId;
    st.cwd = v.cwd ?? st.cwd ?? null;
    emit.session({ id: v.sessionId, ts: at, cwd: st.cwd, version: v.version });
  }
  switch (v.type) {
    case 'user':
      st.busy = true;
      if (v.executionContext?.authType) st.auth = v.executionContext.authType;
      return;
    case 'tool_result':
      st.busy = true;
      return;
    case 'assistant': {
      if (Number.isFinite(v.contextWindowSize)) st.contextWindow = v.contextWindowSize;
      // A turn goes on while the model has asked for a tool.
      const parts = v.message?.parts;
      st.busy = Array.isArray(parts) && parts.some((x) => x?.functionCall);
      return;
    }
    case 'system':
      break;
    default:
      return;
  }
  const pl = v.systemPayload;
  if (v.subtype === 'custom_title' && typeof pl?.customTitle === 'string') {
    emit.session({ id: v.sessionId, title: pl.customTitle.slice(0, 200) });
    return;
  }
  const e = v.subtype === 'ui_telemetry' ? pl?.uiEvent : null;
  if (e?.['event.name'] !== 'qwen-code.api_response') return;
  if (e.model) st.model = e.model;
  const t = tokens({ input: e.input_token_count, output: e.output_token_count, cached: e.cached_content_token_count,
    thoughts: e.thoughts_token_count, total: e.total_token_count }, e.auth_type ?? st.auth);
  if (e.subagent_name) t.context = 0;
  emit.call({ uid: e.execution_id ? `x:${e.execution_id}` : undefined, id: e.response_id ?? v.uuid,
    ts: ms(e['event.timestamp']) ?? at, sessionId: v.sessionId, model: e.model ?? null, ...t });
}

const list = (d) => { try { return fs.readdirSync(d); } catch { return []; } };

/** Subcommands that are not a session. */
const NOT_A_SESSION = new Set(['sessions', 'mcp', 'extensions', 'auth', 'serve', 'install', 'update', 'doctor',
  '--version', '-v', '--help', '-h']);
const SCRIPT = /@qwen-code\/qwen-code\/|(?:^|\/)qwen(?:\.js)?$/;

export default {
  id: 'qwen', label: 'Qwen Code', vendor: 'Alibaba', format: 'jsonl',

  homes() {
    const out = [];
    const seen = new Set();
    const add = (dir, isDefault) => {
      if (seen.has(dir)) return;
      seen.add(dir);
      const runtime = runtimeOf(dir);
      if (isDir(path.join(runtime, 'projects')) || isDir(path.join(runtime, 'usage')) || fs.existsSync(path.join(dir, 'settings.json'))) {
        out.push({ dir, name: path.basename(dir), isDefault, runtime });
      }
    };
    if (process.env.QWEN_HOME) add(expand(process.env.QWEN_HOME), true);
    add(path.join(home(), '.qwen'), !process.env.QWEN_HOME);
    return out;
  },

  files(h) {
    const out = [];
    const add = (f) => { const s = statFile(f); if (s) out.push(s); };
    const projects = path.join(h.runtime, 'projects');
    for (const p of list(projects)) {
      const chats = path.join(projects, p, 'chats');
      for (const n of list(chats)) if (/^[\w-]+\.jsonl$/.test(n)) add(path.join(chats, n));
      for (const n of list(path.join(chats, 'archive'))) if (/^[\w-]+\.jsonl$/.test(n)) add(path.join(chats, 'archive', n));
    }
    const usage = path.join(h.runtime, 'usage');
    for (const n of list(usage)) if (/^token-usage-\d{4}-\d{2}\.jsonl$/.test(n)) add(path.join(usage, n));
    return out;
  },

  owns(h, f) {
    const rel = path.relative(h.runtime, f).split(path.sep);
    const name = rel[rel.length - 1];
    if (rel[0] === 'usage') return rel.length === 2 && /^token-usage-\d{4}-\d{2}\.jsonl$/.test(name);
    return rel[0] === 'projects' && rel[2] === 'chats' && /^[\w-]+\.jsonl$/.test(name)
      && (rel.length === 4 || (rel.length === 5 && rel[3] === 'archive'));
  },

  watch: (h) => [{ dir: path.join(h.runtime, 'projects'), recursive: true }, { dir: path.join(h.runtime, 'usage'), recursive: false }],
  read,

  /**
   * How it signs in, and as whom when its credentials say. An API key is
   * named by where its requests go.
   */
  account(h) {
    const s = readJson(path.join(h.dir, 'settings.json')) ?? {};
    const type = s.security?.auth?.selectedType ?? s.selectedAuthType ?? null;
    if (type === 'qwen-subscription' || type === 'qwen-oauth') {
      const sub = type === 'qwen-subscription';
      const c = readJson(path.join(h.dir, sub ? 'subscription_credentials.json' : 'oauth_creds.json'));
      const tok = sub ? c?.tokens : c;
      if (!tok) return null;
      const plan = sub ? 'Qwen subscription' : 'Qwen OAuth';
      const who = claims(tok.id_token) ?? claims(tok.access_token);
      if (typeof who?.email === 'string') return { id: who.email.toLowerCase(), email: who.email, plan };
      return { id: `${sub ? 'subscription' : 'oauth'}@${h.dir}`, name: plan, plan };
    }
    if (!type) return null;
    let host = null;
    try { host = new URL(s.security?.auth?.baseUrl ?? s.model?.baseUrl).host; } catch { /* none set */ }
    return { id: `${type}@${host ?? h.dir}`, name: host ? `API key (${host})` : `API key (${type})`, plan: 'API key' };
  },

  isProcess(p) {
    if (p.comm === 'qwen') return !NOT_A_SESSION.has(p.argv[1]);
    if (!runs(p, SCRIPT)) return false;
    const i = p.argv.findIndex((a, k) => k > 0 && SCRIPT.test(a));
    return !NOT_A_SESSION.has(p.argv[i + 1]);
  },

  /**
   * The session a running Qwen Code writes: the one it lists itself under in
   * sessions/ while it runs, else the newest in its folder's chats/ since it started.
   */
  sessionOf(p, homes, { cwd }) {
    const env = p.env?.() ?? {};
    const want = env.QWEN_HOME ? expand(env.QWEN_HOME) : path.join(home(), '.qwen');
    const h = homes.find((x) => x.dir === want) ?? homes.find((x) => x.isDefault) ?? homes[0] ?? null;
    if (!h) return { home: null };
    const runtime = env.QWEN_RUNTIME_DIR ? expand(env.QWEN_RUNTIME_DIR) : h.runtime;
    const listed = list(path.join(h.dir, 'sessions')).find((n) => n === `${p.pid}.json` || (n.startsWith(`${p.pid}-`) && n.endsWith('.json')));
    const reg = listed ? readJson(path.join(h.dir, 'sessions', listed)) : null;
    if (typeof reg?.sessionId === 'string' && /^[\w-]+$/.test(reg.sessionId)) {
      const file = path.join(runtime, 'projects', sanitize(reg.cwd ?? cwd), 'chats', `${reg.sessionId}.jsonl`);
      return { home: h, file, sessionId: reg.sessionId };
    }
    if (!cwd) return { home: h };
    const chats = path.join(runtime, 'projects', sanitize(cwd), 'chats');
    const since = (p.startMs ?? 0) - 10_000;
    const newest = list(chats).filter((n) => /^[\w-]+\.jsonl$/.test(n)).map((n) => statFile(path.join(chats, n)))
      .filter((f) => f && f.mtime >= since).sort((a, b) => b.mtime - a.mtime)[0];
    return { home: h, file: newest?.path ?? null };
  },

  /** Busy from a prompt or a tool's answer until the model answers in words; a turn left mid-way goes quiet after ten minutes. */
  status: (st, { written, now }) => (st?.busy && written && now - written < 10 * 60_000 ? 'busy' : 'idle'),
};
