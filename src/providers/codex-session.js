import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { candidates } from './processes.js';
import { DATA_DIR } from '../paths.js';
import { CORES } from '../names.js';
import { home, ms, programFile, short, stripAnsi, tilde } from './util.js';

/**
 * How Codex's sessions are driven (the `session` part of a provider, index.js),
 * as Codex 0.180 has it.
 *
 * Codex keeps no register of what runs. Each running one holds a lock named for
 * its thread, thread-writer-locks/<thread id>.lock, from before anything is
 * said in it, and the thread's rollout (codex.js) from its first message. It
 * holds those of the threads it has left (/clear, /resume) and of its subagents
 * too: the one it is in is the lock taken last that is no subagent's.
 *
 * A rollout says whether a turn is open, but not that Codex has stopped to ask
 * something: the title it gives its terminal does ("Action Required").
 *
 * With its shared background server, which it starts by itself when it can,
 * that server holds the threads and not the Codex in the pane: such a session
 * is not driven from here. One started from here runs without it.
 */

const MAC = () => (process.env.CLAUDE_TRACKER_PLATFORM || process.platform) === 'darwin';
const LOCK = /\/thread-writer-locks\/([0-9a-f]{8}-[0-9a-f-]{27})\.lock$/;
const HEADLESS = new Set(['exec', 'e', 'review']);

/* --- the sessions running ---------------------------------------------------- */

const metas = new Map();     // rollout -> what its first line says; it never changes
function metaOf(file) {
  if (metas.has(file)) return metas.get(file);
  let meta = null;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      // The first line holds the model's whole instructions.
      const buf = Buffer.alloc(1 << 20);
      const text = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString('utf8');
      if (!text.includes('\n')) return null;   // still being written
      meta = JSON.parse(text.slice(0, text.indexOf('\n'))).payload ?? {};
    } finally { fs.closeSync(fd); }
  } catch { return null; }
  meta = { cwd: meta.cwd ?? null, version: meta.cli_version ?? null, subagent: !!meta.source?.subagent };
  if (metas.size > 500) metas.clear();
  metas.set(file, meta);
  return meta;
}

const TAIL = 4 << 20;
const turns = new Map();     // rollout -> { offset, partial, open, at }: whether a turn is open, read on from where it stopped
function turnOf(file) {
  let t = turns.get(file), size;
  try { size = fs.statSync(file).size; } catch { return { open: false, at: null }; }
  if (!t || size < t.offset) {
    if (turns.size > 500) turns.clear();
    t = { offset: Math.max(0, size - TAIL), partial: '', open: false, at: null };
    turns.set(file, t);
  }
  if (size === t.offset) return t;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(1 << 20, size - t.offset));
    while (t.offset < size) {
      const n = fs.readSync(fd, buf, 0, buf.length, t.offset);
      if (!n) break;
      t.offset += n;
      const lines = (t.partial + buf.toString('latin1', 0, n)).split('\n');
      t.partial = lines.pop();
      for (const l of lines) {
        const m = l.slice(0, 300).match(/^\{"timestamp":"([^"]+)".*?"type":"event_msg","payload":\{"type":"(task_started|task_complete|turn_aborted)"/);
        if (m) { t.open = m[2] === 'task_started'; t.at = ms(m[1]); }
      }
    }
  } finally { fs.closeSync(fd); }
  return t;
}

let scanned = { at: 0, procs: [] };
const envs = new Map();      // pid and start -> the variables read once from it
const SCAN_MS = 3000;

/** Whether a Codex home is one read here (codex.js, homes): another's session, as a test's own, is not this tracker's to list or type into. */
const ours = (dir) => (!!process.env.CODEX_HOME && dir === path.resolve(process.env.CODEX_HOME))
  || (path.dirname(dir) === path.resolve(home()) && /^\.codex(?:-[\w.-]+)?$/.test(path.basename(dir)));

function running(isSession, fresh = false) {
  // Listing every process each second is too often, and on a Mac so is asking lsof what each holds.
  if (fresh || Date.now() - scanned.at > SCAN_MS) {
    const procs = candidates().filter((p) => isSession(p) && !p.argv.slice(1).some((a) => HEADLESS.has(a)));
    scanned = { at: Date.now(), procs };
  }
  const out = new Map();
  for (const p of scanned.procs) {
    const files = MAC() ? (p.held ??= p.files()) : p.files();
    const threads = [];
    for (const f of files) {
      const id = f.match(LOCK)?.[1];
      if (!id) continue;
      const file = files.find((x) => x.endsWith(`-${id}.jsonl`)) ?? null;
      const meta = file && metaOf(file);
      if (meta?.subagent) continue;
      let at = 0;
      try { at = fs.statSync(f).mtimeMs; } catch { /* let go of meanwhile */ }
      threads.push({ id, file, meta, at });
    }
    const t = threads.sort((a, b) => b.at - a.at)[0];
    if (!t) continue;
    const key = `${p.pid} ${p.startMs}`;
    if (!envs.has(key)) {
      if (envs.size > 200) envs.clear();
      const { TMUX_PANE, CODEX_HOME, HOME } = p.env();
      envs.set(key, { pane: /^%\d+$/.test(TMUX_PANE ?? '') ? TMUX_PANE : null, dir: path.resolve(CODEX_HOME || path.join(HOME || home(), '.codex')) });
    }
    const { pane, dir } = envs.get(key);
    if (!ours(dir)) continue;
    const turn = t.file ? turnOf(t.file) : { open: false, at: null };
    out.set(p.pid, {
      sessionId: t.id, pid: p.pid, cwd: t.meta?.cwd ?? p.cwd(), name: null, profile: null,
      status: turn.open ? 'busy' : 'idle', waitingFor: null, statusAt: turn.at, startedAt: p.startMs,
      version: t.meta?.version ?? null, pane, home: { dir, file: t.file },
    });
  }
  return out;
}

/** What its terminal's title adds to that: that it has stopped to ask. */
const titled = (title) => (/^\[ [!.] \] Action Required/.test(title) ? { status: 'waiting', waitingFor: 'an answer' } : null);

/* --- what a rollout says ------------------------------------------------------- */

/** What one finished step did, as a few words; null for those that are not told. */
function toolOf(item, cwd) {
  const file = (p) => (cwd && p.startsWith(cwd + path.sep) ? p.slice(cwd.length + 1) : tilde(p));
  switch (item.type) {
    // A command as it was asked for, out of the shell it is run in.
    case 'CommandExecution': return { verb: 'ran', what: short(Array.isArray(item.command) ? item.command.at(-1) : item.command, 120), note: null };
    case 'FileChange': return { verb: 'edited', what: short(Object.keys(item.changes ?? {}).map(file).join(', '), 120) };
    case 'McpToolCall': return { verb: 'used', what: `${item.tool} (${item.server})` };
    case 'WebSearch': return { verb: 'searched the web for', what: short(item.query, 60) };
    case 'ImageView': return { verb: 'read', what: file(String(item.path ?? '')) };
    default: return null;
  }
}

/** Why a turn ended with no answer, in the words Claude Code has for the same. */
const FAILURES = { usage_limit_exceeded: 'rate_limit', rate_limit_exceeded: 'rate_limit', unauthorized: 'authentication_failed', server_overloaded: 'server_error' };
function failureOf(error) {
  const info = error.codex_error_info;
  if (typeof info === 'string') return { kind: FAILURES[info] ?? info, ...(info === 'usage_limit_exceeded' ? { limit: true } : {}) };
  const [[kind, more] = ['error']] = Object.entries(info ?? {});
  const http = more?.http_status_code;
  return { kind: http === 401 ? 'authentication_failed' : http === 429 ? 'rate_limit' : http >= 500 ? 'server_error' : kind };
}

const said = (content) => (content ?? []).map((c) => c?.text ?? '').filter(Boolean).join('\n');

/**
 * What one line of a rollout adds. Each step is written once whole, as an
 * `item_completed`; the `response_item`s beside them are the same as the model
 * is sent it, among instructions no person typed.
 */
function read(e, state) {
  const p = e?.payload;
  if (!p || typeof p !== 'object') return [];
  if (e.type === 'session_meta' || e.type === 'turn_context') { if (p.cwd) state.cwd = p.cwd; return []; }
  if (e.type !== 'event_msg') return [];
  const at = ms(e.timestamp) ?? Date.now();
  if (p.type === 'thread_name_updated' && p.thread_name) { state.title = p.thread_name; return []; }
  if (p.type === 'turn_aborted') return [{ kind: 'note', text: 'interrupted', at, uuid: p.turn_id ?? null }];
  if (p.type === 'task_complete' && p.error) {
    const tools = state.tools ?? [];
    state.tools = [];
    return [{ kind: 'text', text: p.error.message ?? 'it stopped with an error', tools, at, uuid: p.turn_id ?? null, error: true, failure: failureOf(p.error) }];
  }
  if (p.type !== 'item_completed' || !p.item) return [];
  const { item } = p;
  const base = { at, uuid: item.id ?? null };
  if (item.type === 'UserMessage') {
    const text = said(item.content);
    if (!text) return [];
    // A second message in one turn was typed while it worked.
    if (p.turn_id && p.turn_id === state.turn) return [{ kind: 'midturn', text, ...base }];
    Object.assign(state, { turn: p.turn_id ?? null, tools: [], turnTools: 0, lastTool: null, said: null });
    state.title ??= short(text, 80);   // as Codex calls a thread not given a name
    return [{ kind: 'prompt', text, ...base }];
  }
  if (item.type === 'AgentMessage') {
    const text = said(item.content);
    if (!text.trim()) return [];
    const tools = state.tools ?? [];
    state.tools = [];
    state.said = short(text.split('\n').find((l) => l.trim()) ?? '', 160);
    return [{ kind: 'text', text, tools, ...base }];
  }
  const t = toolOf(item, state.cwd);
  if (t) { state.turnTools = (state.turnTools ?? 0) + 1; (state.tools ??= []).push(t); state.lastTool = t; }
  return [];
}

function before(text, state) {
  for (const line of text.split('\n')) {
    if (!/"type":"(?:turn_context|thread_name_updated|UserMessage)"/.test(line.slice(0, 600))) continue;
    try { read(JSON.parse(line), state); } catch { /* cut through at the start */ }
  }
}

/** Told from a line's first bytes: its kinds come before anything that can be long. */
const TURN = /"type":"(?:UserMessage|turn_aborted|session_meta|turn_context)"/;
const ANSWER = /"type":"(?:item_completed|task_complete)"/;
function turnLine(buf, from, end, all) {
  const head = buf.toString('latin1', from, Math.min(end, from + 600));
  return TURN.test(head) || (all && ANSWER.test(head));
}

/* --- the screen ---------------------------------------------------------------- */

const RULE = /^[─━]{8,}\s*$/;
const CHOICE = /^(?:›| ) (\d{1,2})\. (.+?)\s*$/;
const KEYS = /^ {2}(?:Press )?enter /i;   // the line under every menu: what enter and esc do there

/** The menu on screen: where it starts, and its choices, `›` at one of them. A list typed in the input box is none. */
function menu(lines) {
  const i = lines.findLastIndex((l) => /^›/.test(l));
  if (i < 0 || !/^› \d{1,2}\. /.test(lines[i]) || !lines.slice(i).some((l) => KEYS.test(l))) return null;
  let first = i, last = i;
  // A long choice goes on under itself, indented past its number.
  const part = (l) => CHOICE.test(l ?? '') || /^ {5,}\S/.test(l ?? '');
  while (part(lines[first - 1])) first--;
  while (part(lines[last + 1])) last++;
  const choices = lines.slice(first, last + 1).map((l) => l.match(CHOICE)).filter(Boolean);
  return { first, at: Number(lines[i].match(CHOICE)[1]), choices };
}

/** A number picks its choice at once; one past 9 is gone to. */
function options(screen) {
  const m = menu(screen.split('\n'));
  return (m?.choices ?? []).map(([, n, label]) => ({
    label: short(label.replace(/\s{2,}/g, ' · '), 70),
    keys: n <= 9 ? [n] : [...Array(Math.abs(n - m.at)).fill(n > m.at ? 'Down' : 'Up'), 'Enter'],
  }));
}

/**
 * What the choices are about: the indented lines above them, up to the
 * conversation, whose every part begins at the left edge. An approval begins at
 * its question; what is above that is the end of the conversation.
 */
function dialog(screen) {
  const lines = screen.split('\n');
  const m = menu(lines);
  if (!m) return null;
  let start = m.first;
  while (start > 0 && /^(?: {2}|\s*$)/.test(lines[start - 1])) start--;
  const about = lines.slice(start, m.first);
  const asks = about.findLastIndex((l) => /^ {2}(?:Would you like|Do you want) /.test(l));
  const out = about.slice(Math.max(0, asks)).map((l) => l.trim()).filter(Boolean)
    .map((l) => (l.startsWith('$ ') ? { text: short(l.slice(2), 300), code: true } : { text: short(l, 300), code: false }));
  return out.length ? { title: out[0].text, body: out.slice(1, 12) } : null;
}

/**
 * Its input box: from the last `›` on screen, down to the rule under it or, in
 * a small pane, where it has none, to the blank line above the foot of the
 * screen. What it suggests while empty is dim.
 */
function inputBox(raw) {
  const lines = raw.split('\n'), plain = lines.map((l) => stripAnsi(l).trimEnd());
  const top = plain.findLastIndex((l) => /^›/.test(l));
  if (top < 0 || menu(plain)) return null;
  // eslint-disable-next-line no-control-regex
  if (/›(?:\x1b\[[0-9;]*m)* (?:\x1b\[[0-9;]*m)*\x1b\[(?:\d+;)*2(?:;\d+)*m/.test(lines[top])) return { text: '' };
  let end = plain.findIndex((l, i) => i > top && RULE.test(l));
  if (end < 0) {
    end = plain.findLastIndex((l) => l) + 1;
    while (end > top + 1 && plain[end - 1]) end--;
  }
  // Below the box is only its foot: with more of the conversation there, this is something said before.
  if (plain.slice(top + 1).some((l) => /^[^\s─━]/.test(l))) return null;
  return { text: plain.slice(top, end).map((l) => l.slice(2)).join('\n').trimEnd() };
}

/* --- what a start may be given, and whether it can -------------------------------- */

const run = (file, args, { timeout = 15_000, cwd = home(), env = process.env } = {}) => new Promise((resolve) => {
  if (!file) return resolve({ err: new Error('not installed'), out: '' });
  execFile(file, args, { encoding: 'utf8', timeout, cwd, env, maxBuffer: 32 << 20 }, (err, out, errOut) => resolve({ err, out, errOut })).stdin?.end();
});
const ask = (args, how) => run(programFile('codex'), args, how);

/** The models its own menu lists, each with the efforts it takes. */
export function choicesIn(text) {
  const models = JSON.parse(text).models.filter((m) => m.visibility === 'list').map((m) => ({
    id: m.slug, label: m.display_name ?? m.slug, efforts: (m.supported_reasoning_levels ?? []).map((l) => l.effort),
  }));
  // With no model named, what it uses is its settings' to say: only an effort all of them take is sure to do.
  return { models, modelsComplete: true, efforts: (models[0]?.efforts ?? []).filter((e) => models.every((m) => m.efforts.includes(e))) };
}

let asked = { at: 0, answer: null };   // its list can change with the account: asked again each few minutes
async function choices() {
  if (!asked.answer || Date.now() - asked.at > 5 * 60_000) {
    const answer = ask(['debug', 'models']).then(({ err, out }) => {
      try { if (!err) return choicesIn(out); } catch { /* it prints something else now */ }
      if (asked.answer === answer) asked = { at: 0, answer: null };
      return { models: [], modelsComplete: false, efforts: null };
    });
    asked = { at: Date.now(), answer };
  }
  return asked.answer;
}

const SIGN_IN = { what: 'sign in', run: 'codex login', why: null };
async function ready() {
  if (!programFile('codex')) return { signedIn: false, steps: [{ what: 'install it', run: 'npm install -g @openai/codex', why: null }, SIGN_IN] };
  // Its own word, as a sign-in can be in a file, a keyring or a variable.
  const [login, box] = await Promise.all([ask(['login', 'status']), ask(['sandbox', '--', 'true'])]);
  const steps = login.err ? [SIGN_IN] : [];
  // Not in the way of a start: its commands fail, each saying so, and none runs outside.
  if (box.err) steps.push({ what: 'let its sandbox work: until then it can run no command', run: null, why: short(box.errOut || box.err.message, 200) });
  return { signedIn: !login.err, steps };
}

/**
 * The files of saved rules a Codex in `dir` would read that let a command run
 * with no sandbox at all, however it is started: "don't ask again" saves one.
 * Only `codex exec` can be told to leave them out. A rule that names no
 * decision allows.
 */
export function freeing(dir) {
  const folders = [codexHome(), '/etc/codex'];
  for (let d = dir ? path.resolve(dir) : null; d; d = path.dirname(d) === d ? null : path.dirname(d)) folders.push(path.join(d, '.codex'));
  const out = [];
  for (const f of new Set(folders)) {
    let names = [];
    try { names = fs.readdirSync(path.join(f, 'rules')).filter((n) => n.endsWith('.rules')); } catch { continue; }
    for (const n of names) {
      const file = path.join(f, 'rules', n);
      let text;
      try { text = fs.readFileSync(file, 'utf8').replace(/^\s*#.*$/gm, ''); } catch { out.push(file); continue; }   // Codex may read what this can't
      const strict = [...text.matchAll(/\bdecision\s*=\s*["'](?:forbidden|prompt)["']/g)].length;
      if ([...text.matchAll(/\bprefix_rule\s*\(/g)].length > strict || /["']allow["']/.test(text)) out.push(file);
    }
  }
  return out;
}

/* --- whether one may write ---------------------------------------------------------- */

const codexHome = () => path.resolve(process.env.CODEX_HOME || path.join(home(), '.codex'));
const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
const quoted = (s) => (/^[\w./=-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

const settings = ({ effort }) => ['-c', 'check_for_update_on_startup=false', ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : [])];
/**
 * What one that writes is started with besides, over whatever its settings say:
 * its folder and a temporary one of its own to write in, no others and no
 * network; a person, not a model, to answer what it asks; and none of what
 * Codex has that acts outside its sandbox and its hooks.
 */
const WRITES = ['-c', 'sandbox_mode="workspace-write"', '-c', 'sandbox_workspace_write.writable_roots=[]', '-c', 'sandbox_workspace_write.network_access=false',
  '-c', 'sandbox_workspace_write.exclude_slash_tmp=true', '-c', 'approvals_reviewer="user"',
  ...['apps', 'plugins', 'browser_use', 'computer_use', 'skill_mcp_dependency_install'].flatMap((f) => ['--disable', f])];

/**
 * Every flag of one that writes in `dir`. Codex would ask first whether to
 * trust the folder, which is whether to take up settings kept in it: servers,
 * hooks and rules no check had seen. Where it has none (`own`) there is
 * nothing in that to ask, so it is answered here, for this start alone.
 */
const writing = ({ dir, effort }) => [...settings({ effort }), ...WRITES, '-c', `projects={${JSON.stringify(real(dir))}={trust_level="trusted"}}`];

/** Settings for Codex kept in the folder, or above it: not looked at here, so none may be there. */
function own(dir) {
  const homes = [codexHome(), path.join(home(), '.codex')].map(real);
  for (let d = real(dir); ; d = path.dirname(d)) {
    const f = path.join(d, '.codex');
    if (!homes.includes(real(f)) && fs.existsSync(f)) return `${tilde(f)} holds settings of the project's own, which could undo what was looked at`;
    if (d === path.dirname(d)) return null;
  }
}

const guardFile = () => CORES.map((n) => path.join(home(), '.claude', n, 'bin', 'codex-guard')).find((f) => fs.existsSync(f)) ?? null;
const LOOK_MS = 20_000;
const failed = ({ err, out, errOut }) => (err.killed ? `no answer in ${LOOK_MS / 1000} s` : short((errOut || out).replace(/^WARNING:.*$/gm, '').trim() || (typeof err.code === 'number' ? `it failed (${err.code}) and said nothing` : err.message), 200));

/** claude-core's word that its guard holds for a Codex of this home, folder and flags: null, or why it does not. */
async function unguarded(dir, flags) {
  const guard = guardFile();
  if (!guard) return 'nothing here stops a Codex from running what must not be run: claude-core\'s codex-guard is not installed';
  const r = await run(guard, ['check', '--home', codexHome(), '--cwd', dir, '--json', '--', ...flags], { timeout: LOOK_MS });
  let said = null;
  try { said = JSON.parse(r.out); } catch { /* it said something else */ }
  if (!r.err && said?.guarded === true && said.home === real(codexHome()) && said.cwd === real(dir)) return null;
  const why = Array.isArray(said?.why) && said.why.length ? said.why.join('; ') : r.err ? failed(r) : 'codex-guard gave an answer that is not understood';
  return `its commands are not guarded: ${short(why, 400)}`;
}

// In the sandbox: its folder is one to write in, and none of these is.
const HOLDS = 'test -w . || { echo "it could not write in its own folder"; exit; }; for f do if test -w "$f"; then echo "it could write to $f"; exit; fi; done; echo held';
/** Codex's sandbox, seen to run a command in that folder as one that writes would, and to keep it from what must stay as it is. */
async function unboxed(dir, flags) {
  const guard = guardFile();
  const kept = [home(), codexHome(), DATA_DIR, ...(guard ? [real(guard), path.join(path.dirname(path.dirname(real(guard))), 'hooks')] : []), path.join(dir, '.git')].filter((f) => fs.existsSync(f));
  const { TMPDIR: _, ...env } = process.env;   // which would be one more folder to write in
  const r = await ask(['sandbox', ...flags, '--', '/bin/sh', '-c', HOLDS, 'sh', ...kept.map(real)], { timeout: LOOK_MS, cwd: dir, env });
  if (r.err) return `its sandbox can run no command here: ${failed(r)}`;
  return r.out.trim() === 'held' ? null : `its sandbox does not hold there: ${short(r.out, 200) || 'it said nothing'}`;
}

/** The MCP servers it would have there. Each runs outside both, and does what it does with neither asked. */
async function servers(dir, flags) {
  const r = await ask(['mcp', 'list', '--json', ...flags], { timeout: LOOK_MS, cwd: dir });
  let on = null;
  try { on = JSON.parse(r.out).filter((s) => s.enabled !== false).map((s) => String(s.name)); } catch { /* not a list */ }
  if (r.err || !on) return `its MCP servers could not be listed: ${r.err ? failed(r) : 'codex gave an answer that is not understood'}`;
  return on.length ? `an MCP server runs outside its sandbox and its guard: ${on.join(', ')}. Take ${on.length > 1 ? 'them' : 'it'} out of its settings, or set enabled = false` : null;
}

const freed = (dir) => {
  const free = freeing(dir);
  return free.length ? `rules saved in ${free.map(tilde).join(', ')} let commands out of its sandbox. Take out those that allow` : null;
};

/** Null only when all of it was seen to hold, just now, for that folder and those flags. */
async function readOnly({ dir = null, effort = null } = {}) {
  const at = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ct-codex-'));
  try {
    const flags = writing({ dir: at, effort });
    const whys = (await Promise.all([unguarded(at, flags), unboxed(at, flags), servers(at, flags), own(at), freed(at)])).filter(Boolean);
    return whys.length ? whys.join('. Also, ') : null;
  } finally { if (!dir) fs.rmSync(at, { recursive: true, force: true }); }
}

const COMMANDS = { exit: 'quit', compact: 'compact', clear: 'clear', model: 'model' };

/** `isSession(p)`: whether a process is one of Codex's sessions (codex.js). */
export const codexSession = (isSession) => ({
  who: 'Codex', program: 'codex',

  running: (fresh) => running(isSession, fresh),
  titled,
  headless: () => false,   // left out above, where a word of a prompt can't be taken for one
  transcript: (e) => e.home?.file ?? null,
  read, before,
  when: (e) => Date.parse(e.timestamp),
  turnLine,

  options, dialog, inputBox,
  pasted: true,   // typed in a burst it is taken for a paste, and the Enter after it for one more line of that
  clearKeys: ['C-e', 'C-u', 'BSpace', 'Delete'],
  interruptKeys: ['esc'],

  choices, ready,
  readOnly,
  /**
   * In Codex's own sandbox either way, and never past it unasked: only to read,
   * or, once `readOnly` has said null, to write in its folder. Then what it
   * asks to do outside, a commit among it, goes to whoever is there to answer,
   * and is refused where no one is. Its shared server is left out (above), and
   * so is its question about updating, which would hold up a start.
   *
   * One that writes is the Codex, the home and the settings that were looked
   * at, whatever the shell in its pane would have picked.
   */
  start({ model, effort, skipPermissions, dir, writes = false, asks = false }) {
    if (skipPermissions) throw new Error('Codex is started from here only in its sandbox: skipPermissions is not for it');
    const free = freed(dir);
    if (free) throw new Error(`Codex would not be held to its sandbox there: ${free}`);
    const flags = (writes ? writing({ dir, effort }) : settings({ effort })).map(quoted).join(' ');
    const program = writes ? `CODEX_HOME=${quoted(codexHome())} TMPDIR="$(mktemp -d /var/tmp/codex.XXXXXX)" ${quoted(programFile('codex') ?? 'codex')}` : 'codex';
    return `${program} --no-daemon -s ${writes ? 'workspace-write' : 'read-only'} -a ${writes && asks ? 'on-request' : 'never'}${model ? ` -m ${model}` : ''} ${flags}`;
  },
  limited: (f) => !!f.limit,   // which it says apart from a call refused in passing
  resume: (id) => `codex resume ${id}`,
  command: (name, arg = '') => (COMMANDS[name] ? `/${COMMANDS[name]}${arg ? ` ${arg}` : ''}` : null),
});
