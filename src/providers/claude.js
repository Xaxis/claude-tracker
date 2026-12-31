import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, HOME, REPO_DIR, discoverProfiles, ensureDataDir, nodeBinary, registryEntry } from '../paths.js';
import { programFile, readJson, readText, short, stripAnsi, tilde } from './util.js';

/**
 * Anthropic's Claude Code: how its sessions are found, read and driven (the
 * `session` part of a provider, index.js). What it has used and who is signed
 * in is read by ingest.js and accounts.js.
 *
 * Claude Code registers every running process in its profile's `sessions/`
 * directory, with the tmux pane it was started in and whether it is busy, idle,
 * or waiting on the person at the keyboard. Its transcript has everything said
 * either way.
 */

/* --- the sessions running ---------------------------------------------------- */

// Looking for profiles walks the home directory; once a tick is too often.
let profiles = null, profilesAt = 0;
function profilesNow(fresh = false) {
  if (fresh || !profiles || Date.now() - profilesAt > 30_000) { profiles = discoverProfiles(); profilesAt = Date.now(); }
  return profiles;
}

/**
 * The live processes in every profile's session registry, once each. `fresh`
 * while a Claude just started has yet to show up: it may be the first ever to
 * run in its profile, which only now becomes one.
 */
function registered(fresh = false) {
  const byPid = new Map();
  for (const profile of profilesNow(fresh)) {
    let names = [];
    try { names = fs.readdirSync(profile.sessionsDir); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      const s = registryEntry(path.join(profile.sessionsDir, n));
      if (!s?.sessionId || !s.pid) continue;
      try { process.kill(s.pid, 0); } catch (err) { if (err.code !== 'EPERM') continue; }
      // A copied profile carries a copy of the registry; the newest entry is the live one.
      const prev = byPid.get(s.pid);
      if (!prev || (s.updatedAt ?? 0) > (prev.s.updatedAt ?? 0)) byPid.set(s.pid, { profile, s, file: path.join(profile.sessionsDir, n) });
    }
  }
  return new Map([...onePerSession(byPid)].map(([pid, e]) => [pid, entryOf(e)]));
}

/**
 * One process per session. A Claude suspended with ^Z stays alive and registered,
 * and the `claude --continue` started after it names the same session: listed
 * twice, it reads as two sessions and a reader keyed by session id refuses the list.
 * The one that wrote its entry last is the one in use.
 */
export function onePerSession(byPid) {
  const at = (s) => s.updatedAt ?? s.startedAt ?? 0;
  const best = new Map();
  for (const [pid, e] of byPid) {
    const was = best.get(e.s.sessionId);
    if (!was || at(e.s) > at(was[1].s) || (at(e.s) === at(was[1].s) && (e.s.startedAt ?? 0) > (was[1].s.startedAt ?? 0)))
      best.set(e.s.sessionId, [pid, e]);
  }
  return new Map(best.values());
}

/** A registry entry in the words every provider's sessions are told in (index.js). */
const entryOf = ({ profile, s }) => ({
  sessionId: s.sessionId, pid: s.pid, cwd: s.cwd ?? null, name: s.name ?? null,
  status: s.status ?? null, waitingFor: s.status === 'waiting' ? s.waitingFor ?? 'input' : null,
  statusAt: s.statusUpdatedAt ?? s.updatedAt ?? null, startedAt: s.startedAt ?? null, version: s.version ?? null,
  pane: typeof s.tmux === 'string' ? s.tmux.match(/(%\d+)$/)?.[1] ?? null : null, profile: profile.name, home: profile,
});

/** Where a session's transcript is: under its launch directory's slug, or wherever it is. */
function transcriptOf({ home: profile, sessionId }, cwd) {
  const name = `${sessionId}.jsonl`;
  if (cwd) {
    const p = path.join(profile.projectsDir, cwd.replace(/[^a-zA-Z0-9]/g, '-'), name);
    if (fs.existsSync(p)) return p;
  }
  let slugs = [];
  try { slugs = fs.readdirSync(profile.projectsDir); } catch { return null; }
  for (const slug of slugs) {
    const p = path.join(profile.projectsDir, slug, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/* --- what a transcript says ------------------------------------------------- */

/** One tool call, as a few words: what it did and to what. */
export function toolSummary(block, cwd = null) {
  const i = block.input ?? {};
  const file = (p) => {
    if (!p) return '';
    const rel = cwd && p.startsWith(cwd + path.sep) ? p.slice(cwd.length + 1) : p;
    return rel.startsWith(HOME + path.sep) ? `~${rel.slice(HOME.length)}` : rel;
  };
  const name = String(block.name ?? '');
  switch (name) {
    case 'Bash': return { verb: 'ran', what: short(i.command, 120), note: i.description ? short(i.description, 80) : null };
    case 'Edit': case 'MultiEdit': case 'Write': case 'NotebookEdit':
      return { verb: 'edited', what: file(i.file_path ?? i.notebook_path) };
    case 'Read': return { verb: 'read', what: file(i.file_path) };
    case 'Grep': case 'Glob': return { verb: 'searched', what: short(i.pattern, 60) };
    case 'WebFetch': return { verb: 'fetched', what: short(i.url, 80) };
    case 'WebSearch': return { verb: 'searched the web for', what: short(i.query, 60) };
    case 'Agent': case 'Task': return { verb: 'started agent', what: short(i.description ?? i.subagent_type, 60) };
    case 'Skill': return { verb: 'used skill', what: short(i.skill, 40) };
    case 'TodoWrite': case 'TaskCreate': case 'TaskUpdate': case 'TaskList': case 'TaskGet': case 'ToolSearch': return null;
    default: {
      const m = name.match(/^mcp__(.+?)__(.+)$/);
      return m ? { verb: 'used', what: `${m[2]} (${m[1]})` } : { verb: 'used', what: name };
    }
  }
}

/**
 * Why Claude Code stopped with an error of its own instead of an answer, as
 * it names it (`rate_limit`, `authentication_failed`, `server_error`, …), and
 * when a usage limit says it resets.
 */
function failureOf(e) {
  const resets = Number(e.quotaLimits?.resetsAt);
  return { kind: String(e.error ?? 'error'), ...(resets > 0 ? { resetsAt: resets < 1e12 ? resets * 1000 : resets } : {}) };
}

/** The text of a user entry's content, or null for tool results. */
function userText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.some((b) => b?.type === 'tool_result')) return null;
  return content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
}

/**
 * What one transcript line adds to the conversation, as seen from outside:
 * what the person typed, what Claude wrote, and what it did in between. Tool
 * calls are held in `state.tools` until the next thing Claude writes, which
 * carries them. Subagents' turns, injected context and other sessions'
 * messages are left out - they are not the conversation.
 */
export function readEntry(e, state) {
  const out = [];
  if (!e || e.isSidechain) return out;
  // Where it works now: sessions restored from a shell in ~ carry on wherever they cd'd.
  if (e.cwd) state.cwd = e.cwd;
  // A title the person gave it outranks the one Claude Code made up.
  if (e.type === 'ai-title' && e.aiTitle) { if (!state.named) state.title = e.aiTitle; return out; }
  if (e.type === 'custom-title' && e.customTitle) { state.title = e.customTitle; state.named = true; return out; }
  const at = Date.parse(e.timestamp) || Date.now();
  // A message the person sent while Claude worked, handed to it mid-turn.
  if (e.type === 'attachment' && e.attachment?.type === 'queued_command' && e.attachment.commandMode === 'prompt') {
    const p = e.attachment.prompt;
    const text = typeof p === 'string' ? p : Array.isArray(p) ? p.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '';
    const origin = e.attachment.origin ?? e.origin;
    if (text && (origin ? origin.kind === 'human' : !/^\s*</.test(text))) out.push({ kind: 'midturn', text, at, uuid: e.uuid });
    return out;
  }
  if (e.type === 'user') {
    const text = userText(e.message?.content);
    if (text == null || e.isMeta || e.isCompactSummary) return out;
    if (/^\[Request interrupted by user/.test(text)) {
      out.push({ kind: 'note', text: 'interrupted', at, uuid: e.uuid });
      return out;
    }
    const cmd = text.match(/<command-name>([^<]*)<\/command-name>/);
    if (cmd) {
      const args = text.match(/<command-args>([^<]*)<\/command-args>/)?.[1]?.trim();
      out.push({ kind: 'prompt', text: `${cmd[1].trim()}${args ? ` ${args}` : ''}`, command: true, at, uuid: e.uuid });
      return out;
    }
    const stdout = text.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
    if (stdout) {
      // Clipped with its lines kept: command output is often a table.
      const t = stripAnsi(stdout[1]).replace(/[ \t]+$/gm, '').trim();
      if (t) out.push({ kind: 'note', text: t.length > 1500 ? `${t.slice(0, 1499)}…` : t, at, uuid: e.uuid });
      return out;
    }
    // Only what a person typed. Newer versions say where each prompt came from,
    // and once a transcript has said so, a prompt that does not is something
    // injected. Older ones are told apart by how injected text is worded.
    if (e.origin || e.promptSource) state.origins = true;
    const human = e.origin ? e.origin.kind === 'human'
      : e.promptSource ? e.promptSource === 'typed' || e.promptSource === 'queued'
        : !state.origins && !/^\s*</.test(text) && !/^(Caveat:|Another Claude session sent a message)/.test(text);
    if (!human) return out;
    state.tools = [];
    state.turnTools = 0;
    state.lastTool = null;
    state.said = null;
    out.push({ kind: 'prompt', text, at, uuid: e.uuid, queued: e.promptSource === 'queued' });
    return out;
  }
  if (e.type === 'assistant') {
    for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (b?.type === 'text' && b.text?.trim()) {
        out.push({ kind: 'text', text: b.text, tools: state.tools ?? [], at, uuid: e.uuid, error: !!e.isApiErrorMessage, ...(e.isApiErrorMessage ? { failure: failureOf(e) } : {}) });
        state.tools = [];
        state.said = short(b.text.split('\n').find((l) => l.trim()) ?? '', 160);
      } else if (b?.type === 'tool_use') {
        const t = toolSummary(b, e.cwd);
        state.turnTools = (state.turnTools ?? 0) + 1;
        if (t) { (state.tools ??= []).push(t); state.lastTool = t; }
      }
    }
  }
  return out;
}

/**
 * What a transcript said of itself in `text`, its lines up to where a read is
 * resumed from: its title, and the folder it works in.
 */
function before(text, state) {
  for (const line of text.split('\n')) {
    if (!/"type":"(ai|custom)-title"/.test(line)) continue;
    try { readEntry(JSON.parse(line), state); } catch { /* cut through at the start */ }
  }
  const cwd = [...text.matchAll(/"cwd":"((?:[^"\\]|\\.)*)"/g)].at(-1)?.[1];
  if (cwd) try { state.cwd = JSON.parse(`"${cwd}"`); } catch { /* keep the registry's */ }
}

/* --- which of its lines make a turn ------------------------------------------ */

const HEAD = 1024;
const OPEN = Buffer.from('{"type":"');
const OPEN_USER = Buffer.from('{"type":"user"');
const OPEN_ASSISTANT = Buffer.from('{"type":"assistant"');
const ATTACHMENT = Buffer.from('"attachment":{');
const MESSAGE = Buffer.from('"message":{');
const USER = Buffer.from('"type":"user"');
const RESULT = Buffer.from('"type":"tool_result"');

const at0 = (buf, from, end, prefix) => end - from >= prefix.length && buf.compare(prefix, 0, prefix.length, from, from + prefix.length) === 0;
const find = (buf, needle, from, end) => { const i = buf.subarray(from, end).indexOf(needle); return i < 0 ? -1 : from + i; };

/**
 * Whether a transcript line can matter to a turn: a user entry that is not a
 * tool result (a prompt, a command, an interruption) and, with `all`, an
 * assistant entry. Decided from the line's first bytes where they settle it -
 * Claude Code's own records (`{"type":"data-flow-records"`, …) and attachments
 * (reminders, snapshots) are most of a long transcript's bytes - and otherwise
 * from the whole line, as before. A line let through is parsed and read for
 * what it is; one held back is never anything a turn is made of.
 */
export function wanted(buf, from, end, all = false) {
  if (buf[from] !== 0x7b) return false;
  const head = Math.min(end, from + HEAD);
  let user;
  if (at0(buf, from, end, OPEN)) {
    if (at0(buf, from, end, OPEN_USER)) user = true;
    else return all && at0(buf, from, end, OPEN_ASSISTANT);
  } else {
    const att = find(buf, ATTACHMENT, from, head);
    if (att >= 0) {
      const msg = find(buf, MESSAGE, from, head);
      if (msg < 0 || att < msg) return false;
    }
    user = find(buf, USER, from, head) >= 0 || find(buf, USER, from, end) >= 0;
  }
  if (!user) return all;
  return find(buf, RESULT, from, head) < 0 && find(buf, RESULT, from, end) < 0;
}

/* --- the screen ------------------------------------------------------------- */

const RULE = /^\s*[─━▔▁╌┄═-]{8,}\s*$/;

/**
 * The choices a dialog on screen offers, and the keys that pick each one.
 * Numbered menus take the number; a cursor menu (`❯` beside one line) takes
 * arrow presses and Enter. Only the part below the last horizontal rule is
 * read: above it is the conversation, where `❯` marks things already said.
 */
export function screenOptions(screen) {
  const lines = screen.split('\n');
  let start = 0;
  for (let i = lines.length - 1; i >= 0; i--) if (RULE.test(lines[i])) { start = i + 1; break; }
  const region = lines.slice(start);
  const numbered = [];
  for (const l of region) {
    // A menu longer than the screen marks where it scrolls with an arrow.
    const m = l.match(/^\s*(?:[❯›>↓↑]\s*)?(\d{1,2})\.\s+(.+?)\s*$/);
    if (!m) continue;
    const n = Number(m[1]);
    if (n === 1 && numbered.length) numbered.length = 0;    // a second menu starts: keep the later one
    if (n !== numbered.length + 1) continue;
    numbered.push({ label: short(m[2].replace(/\s{2,}/g, ' · '), 70), keys: n <= 9 ? [String(n)] : null });
  }
  if (numbered.length >= 2) {
    // Past 9, pick by moving the cursor there.
    const cur = region.findIndex((l) => /^\s*[❯›]\s*\d/.test(l));
    const curN = cur >= 0 ? Number(region[cur].match(/(\d+)\./)[1]) : 1;
    return numbered.map((o, i) => o.keys ? o : { ...o, keys: [...Array(Math.abs(i + 1 - curN)).fill(i + 1 > curN ? 'Down' : 'Up'), 'Enter'] });
  }
  const at = region.findIndex((l) => /^\s*❯ \S/.test(l));
  if (at < 0) return [];
  const col = region[at].indexOf('❯') + 2;
  const sibling = (l) => l.length > col && /^\s*$/.test(l.slice(0, col)) && l[col] !== ' ';
  let first = at, last = at;
  while (first > 0 && sibling(region[first - 1])) first--;
  while (last < region.length - 1 && sibling(region[last + 1])) last++;
  if (last === first) return [];
  const out = [];
  for (let i = first; i <= last; i++) {
    const d = i - at;
    out.push({ label: short(region[i].slice(col), 70), keys: [...Array(Math.abs(d)).fill(d > 0 ? 'Down' : 'Up'), 'Enter'] });
  }
  return out;
}

const SOLID = /^\s*[─━▔═]{8,}\s*$/;
const DASHED = /^\s*[╌┄-]{8,}\s*$/;
const HINT = /(Esc to |Enter to |Tab to |to navigate|to adjust|this session only|ctrl\+\w to|^Tip: )/i;

/**
 * The dialog on screen as a person would read it out: its title, what it is
 * about, and the question - without its choices (they are buttons), the key
 * hints, or the conversation above it. Lines between dashed rules, where Claude
 * Code shows the command or file in question, are marked as code.
 */
export function screenDialog(screen) {
  const lines = screen.split('\n');
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (SOLID.test(lines[i])) { start = i + 1; break; }
  if (start < 0) return null;
  const labels = screenOptions(screen).map((o) => o.label.replace(/…$/, ''));
  const isOption = (l) => /^[❯›>↓↑]?\s*\d{1,2}\.\s/.test(l) || /^❯\s/.test(l)
    || labels.some((x) => x && l.replace(/\s{2,}/g, ' · ').startsWith(x));
  const out = [];
  let code = false;
  for (const raw of lines.slice(start)) {
    if (DASHED.test(raw)) { code = !code; continue; }
    const l = raw.trim();
    if (!l || isOption(l) || HINT.test(l)) continue;
    out.push({ text: short(l, 300), code });
  }
  if (!out.length) return null;
  return { title: out[0].text, body: out.slice(1, 12) };
}

/**
 * What is in Claude Code's input box, from a capture with its colours: the
 * lines from the `❯` prompt down to the rule under it. A dim line straight
 * after the prompt is the placeholder, not something typed.
 */
export function inputBox(rawScreen) {
  const lines = rawScreen.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const plain = stripAnsi(lines[i]);
    if (!/^[❯!] /.test(plain)) continue;
    const text = [plain.slice(2)];
    let j = i + 1;
    for (; j < lines.length && !RULE.test(stripAnsi(lines[j])); j++) text.push(stripAnsi(lines[j]).replace(/^ {2}/, ''));
    if (j >= lines.length) continue;   // not the box: the box has its rule below it
    const after = lines[i].slice(lines[i].indexOf(' ') + 1);
    if (/^(\x1b\[[0-9;]*m)*\x1b\[2m/.test(after) && text.length === 1) return { text: '' };  // eslint-disable-line no-control-regex
    return { text: text.join('\n').replace(/\s+$/, '') };
  }
  return null;
}

/* --- signing in as a set-up account -------------------------------------------- */

/** The token in an env file: `CLAUDE_CODE_OAUTH_TOKEN=…`, maybe exported, maybe quoted. */
function tokenIn(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?CLAUDE_CODE_OAUTH_TOKEN\s*=\s*(.*?)\s*$/);
    const v = m?.[1].replace(/^(['"])(.*)\1$/, '$2');
    if (v) return v;
  }
  return null;
}

/**
 * What a session on one of the director's accounts starts with: the account's
 * own profile and token. Refused, saying what to do, until both are ready.
 * Whether a folder is trusted there is Claude Code's call, made as it starts:
 * its rule changes between versions (2.1.337 stopped counting a trusted folder
 * above a git repo), so a start that stops to ask is refused saying how to
 * answer it.
 */
function account(name, { envFile, profile }) {
  const token = tokenIn(envFile);
  if (!token) throw new Error(`account ${name} has no token yet: CLAUDE_CODE_OAUTH_TOKEN in ${tilde(envFile)}`);
  if (!/^[\w.~+/=-]+$/.test(token)) throw new Error(`the token in ${tilde(envFile)} does not look like one`);
  const cfg = readJson(path.join(profile, '.claude.json'));
  if (!cfg?.hasCompletedOnboarding) throw new Error(`${tilde(profile)} is not set up yet: run \`CLAUDE_CONFIG_DIR=${tilde(profile)} claude\` once, with its token set, to choose a theme`);
  return { CLAUDE_CONFIG_DIR: profile, CLAUDE_CODE_OAUTH_TOKEN: token };
}

/* --- the models and efforts it takes -------------------------------------------- */

/**
 * As `claude --help` says them, the one place it lists either: every effort
 * level, and a few of its model aliases, given as examples ("e.g."). It takes
 * more models than those, so the list is never said to be complete.
 */
export function choicesIn(help) {
  const about = (flag) => help.match(new RegExp(`^ *--${flag} <[^>]*>([\\s\\S]*?)(?=^ {1,6}-|^\\S|(?![\\s\\S]))`, 'm'))?.[1].replace(/\s+/g, ' ') ?? '';
  const names = [...about('model').matchAll(/'([a-z][\w.[\]-]*)'/g)].map((m) => m[1]);
  return {
    models: names.map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1) })), modelsComplete: false,
    efforts: (about('effort').match(/\(([a-z, ]+)\)/)?.[1] ?? '').split(',').map((x) => x.trim()).filter(Boolean),
  };
}

let asked = { key: null, answer: null };   // the program file as it was -> what it said: asked again once it is updated
async function choices() {
  const none = { models: [], modelsComplete: false, efforts: null };
  let file = programFile('claude'), key;
  if (!file) return none;
  try { file = fs.realpathSync(file); const s = fs.statSync(file); key = `${file} ${s.size} ${s.mtimeMs}`; } catch { return none; }
  if (asked.key !== key) {
    const answer = new Promise((resolve) => {
      execFile(file, ['--help'], { encoding: 'utf8', timeout: 15_000, cwd: HOME, env: { ...process.env, DISABLE_AUTOUPDATER: '1' } }, (err, out) => {
        if (err && asked.answer === answer) asked = { key: null, answer: null };
        resolve(err ? none : choicesIn(out));
      }).stdin?.end();
    });
    asked = { key, answer };
  }
  return asked.answer;
}

/* --- the board --------------------------------------------------------------------- */

const quoted = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

/**
 * What gives a Claude Code the board: its tool server and its hook, named on
 * the command line, so nothing is written in a project or in the user's
 * settings. Both add to what those hold, and a server named there is not asked
 * about. The files are in the tracker's own folder, for this user alone.
 *
 * Of two --settings Claude Code takes only the last, so `settings`, the ones
 * the person gave it, go into one file with the hook, this process's own.
 */
export function boardFlags(settings = null) {
  const cli = path.join(REPO_DIR, 'bin', 'cli.js');
  const file = (name, doc) => {
    const f = path.join(ensureDataDir(), name), text = `${JSON.stringify(doc, null, 2)}\n`;
    if (readText(f) !== text) {
      fs.writeFileSync(`${f}.${process.pid}`, text, { mode: 0o600 });
      fs.renameSync(`${f}.${process.pid}`, f);
    }
    return f;
  };
  const group = { hooks: [{ type: 'command', command: `CLAUDE_TRACKER_DIR=${quoted(DATA_DIR)} ${quoted(nodeBinary())} ${quoted(cli)} board hook 2>/dev/null; true`, timeout: 5 }] };
  const hooks = { ...settings?.hooks };
  for (const e of ['SessionStart', 'UserPromptSubmit', 'PostToolUse']) hooks[e] = [...hooks[e] ?? [], group];
  // The person turned the board on: its own tools, and no others, are used without asking them each time.
  const permissions = { ...settings?.permissions, allow: [...settings?.permissions?.allow ?? [], 'mcp__board'] };
  return [
    '--mcp-config', file('board-mcp.json', { mcpServers: { board: { command: nodeBinary(), args: [cli, 'board', 'mcp'], env: { CLAUDE_TRACKER_DIR: DATA_DIR } } } }),
    '--settings', file(settings ? `board-settings-${process.pid}.json` : 'board-settings.json', { ...settings, hooks, permissions }),
  ];
}

/* --- the provider ----------------------------------------------------------------- */

const COMMANDS = new Set(['compact', 'clear', 'model', 'context', 'resume', 'exit']);

export default {
  id: 'claude-code', label: 'Claude Code', vendor: 'Anthropic',

  session: {
    who: 'Claude',
    program: 'claude',

    running: registered,
    headless: (args) => / (-p|--print)( |$)/.test(` ${args} `),
    transcript: transcriptOf,

    read: readEntry,
    before,
    when: (e) => Date.parse(e.timestamp),
    turnLine: wanted,

    options: screenOptions,
    dialog: screenDialog,
    inputBox,
    clearKeys: ['C-e', 'C-u', 'BSpace', 'Delete'],
    interruptKeys: ['esc'],

    choices,
    board: true,
    start({ model, effort, skipPermissions, board }) {
      const base = process.env.CLAUDE_TRACKER_LAUNCH || 'claude';
      return `${base}${skipPermissions ? ' --dangerously-skip-permissions' : ''}${model ? ` --model ${model}` : ''}${effort ? ` --effort ${effort}` : ''}${board ? ` ${boardFlags().map((a) => (a.startsWith('--') ? a : quoted(a))).join(' ')}` : ''}`;
    },
    command: (name, arg = '') => (COMMANDS.has(name) ? `/${name}${arg ? ` ${arg}` : ''}` : null),

    // It says which mode it is in at the foot of its screen.
    mode: {
      keys: ['shift-tab'],
      read(screen) {
        const l = screen.split('\n').reverse().find((x) => /mode on|accept edits on|plan mode/i.test(x));
        return l ? l.replace(/\(shift\+tab.*$/i, '').replace(/·.*$/, '').trim() : null;
      },
    },

    // A call refused for coming too fast is a rate_limit too, but says nothing of a plan's limit.
    limited: (f) => f.kind === 'rate_limit' && f.resetsAt > 0,
    async pool(id, standing, now) {
      const { poolOut } = await import('../failover.js');   // not above: it reads the providers itself
      const dir = standing.live.find((s) => !s.machine && s.sessionId === id)?.profileDir;
      return dir ? poolOut(dir, standing, now) : { out: false, until: null };
    },
    resume: (id) => `claude --resume ${id}`,

    account,
    answerIn: (profile) => `run \`CLAUDE_CONFIG_DIR=${tilde(profile)} claude\` in that folder, or in the git repo it is a worktree of, since trusting a repo trusts its worktrees`,
  },
};
