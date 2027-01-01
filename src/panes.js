import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isOn } from './board.js';
import { db } from './db.js';
import { projectOf } from './machine.js';
import { DATA_DIR, ensureDataDir, HOME } from './paths.js';
import { checkReady, DRIVEN, driverOf, toStart, whyReadOnly } from './providers/index.js';
import { stripAnsi } from './providers/util.js';

/**
 * The agents' sessions running in tmux panes on this machine: what each one
 * says, and a way to type into it.
 *
 * Each provider (providers/index.js, `session`) says which of its sessions run,
 * in which pane, and whether each is busy, idle, or waiting on the person at the
 * keyboard - a permission prompt, a question, a dialog - and reads its
 * transcript, which has everything said either way. So a session can be
 * followed without touching it, and driven exactly as from its keyboard: keys
 * typed into the pane run slash commands, answer prompts and interrupt turns,
 * which nothing else that reaches a running session can do.
 *
 * Keys are only ever sent to a pane whose foreground program is the agent's
 * process expected there. If it has exited, the pane is a shell, and text
 * typed into it would run as a command. Ctrl-C is never sent: two of them close
 * Claude Code, and the first only arms the second.
 */

const PROC = () => process.env.CLAUDE_TRACKER_PROC || '/proc';
const TICK_MS = Number(process.env.CLAUDE_TRACKER_PANES_MS) || 1000;
// Which pane each process is in hardly ever changes; checking it costs a ps
// and a tmux call, so it is redone on a slower beat - and before every action.
const PLACE_MS = 5000;
const BACKFILL_BYTES = 256 * 1024;
const CATCH_UP_BYTES = 4 * 1024 * 1024;
const CATCH_UP_ITEMS = 8;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function exec(cmd, args, { input, timeout = 5000, maxBuffer = 4 << 20 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { encoding: 'utf8', timeout, maxBuffer }, (err, stdout, stderr) => {
      if (err) { err.message = (stderr || err.message).trim(); err.stdout = stdout; reject(err); } else resolve(stdout);
    });
    if (input != null) child.stdin.end(input);
  });
}

/** Whether a session runs on the tmux server something was started on: pane ids are each server's own, and repeat. One server can go by two paths, as in /tmp and /private/tmp on a Mac. */
export const onServer = (s, started) => started.socket == null || s.socket == null || s.socket === started.socket || real(s.socket) === real(started.socket);
/**
 * A folder as `new-session -c` takes it, which expands formats: `#(cmd)` in a
 * name would be run. Doubled, a # is itself; before a [ it already is. A ; at
 * its end would end the command. Nothing else given to tmux both comes from
 * outside and is expanded: session names are made of letters, digits, _ and -,
 * and typed text goes to send-keys.
 */
const unexpanded = (dir) => dir.replace(/#+(?![#[])/g, '$&$&').replace(/;$/, '\\;');
const tmux = (socket, args, opts) => exec('tmux', socket ? ['-S', socket, ...args] : args, opts);

/**
 * Pane captures, those asked for within a few milliseconds of each other done
 * by one tmux per server: one process, not one each. Overlook asks for every
 * session's screen at once, and each tmux started from this process blocks it
 * while the kernel copies its memory map. In the one command line, a mark
 * after each capture says where it ends; tmux stops at a pane that has gone,
 * so that one fails and those after it are asked again.
 */
export function capturer({ wait = 5, run = tmux } = {}) {
  const queues = new Map();   // socket -> capture key -> job
  async function flush(socket, jobs) {
    while (jobs.length) {
      const mark = `ct-${crypto.randomBytes(9).toString('hex')}`;
      const args = [];
      for (const j of jobs) args.push(...(args.length ? [';'] : []), 'capture-pane', '-p', ...(j.colours ? ['-e'] : []), '-t', j.pane, ';', 'display-message', '-p', mark);
      let text, failed = null;
      try { text = await run(socket, args, { timeout: 10_000, maxBuffer: 64 << 20 }); } catch (err) { failed = err; text = err.stdout ?? ''; }
      const parts = String(text).split(`${mark}\n`);
      const got = Math.min(parts.length - 1, jobs.length);
      for (let i = 0; i < got; i++) jobs[i].settle(null, parts[i]);
      const bad = jobs[got];
      if (!bad) return;
      if (!failed || failed.killed || failed.signal || !new RegExp(`${bad.pane}\\b`).test(failed.message)) {
        for (const j of jobs.slice(got)) j.settle(failed ?? new Error('tmux printed nothing for it'));
        return;
      }
      bad.settle(failed);
      jobs = jobs.slice(got + 1);
    }
  }
  return (socket, pane, colours = false) => new Promise((resolve, reject) => {
    let q = queues.get(socket);
    if (!q) {
      q = new Map();
      queues.set(socket, q);
      setTimeout(() => { queues.delete(socket); flush(socket, [...q.values()]).catch(() => {}); }, wait);
    }
    const key = `${pane} ${colours ? 'e' : ''}`;
    let j = q.get(key);
    if (!j) {
      const waiters = [];
      j = { pane, colours, waiters, settle: (err, v) => { for (const w of waiters) if (err) w.reject(err); else w.resolve(v); } };
      q.set(key, j);
    }
    j.waiters.push({ resolve, reject });
  });
}

/* --- what each pane holds --------------------------------------------------- */

/** The tmux server a process runs under, from its TMUX variable; null for the default one. */
const socketCache = new Map();
async function tmuxSocket(pid) {
  if (socketCache.has(pid)) return socketCache.get(pid);
  let env = '';
  try {
    env = fs.readFileSync(`${PROC()}/${pid}/environ`, 'utf8').replace(/\0/g, '\n');
  } catch {
    // No /proc (a Mac): ps prints a process's environment after its command.
    try { env = await exec('ps', ['eww', '-o', 'command=', '-p', String(pid)]); } catch (err) {
      if (err.code !== 1) throw err;   // 1: gone; anything else, ps could not say
    }
  }
  const sock = env.match(/(?:^|\s)TMUX=([^,\s]+),/m)?.[1] ?? null;
  if (socketCache.size > 500) socketCache.clear();
  socketCache.set(pid, sock);
  return sock;
}

/**
 * The terminal a /proc tty number names, as ps names it: `pts/N` for a pseudo-
 * terminal (major 136 to 143, as tmux's panes all are), `ttyN` for a console.
 */
export function ttyName(nr) {
  if (!nr) return null;
  const major = (nr >> 8) & 0xfff, minor = (nr & 0xff) | ((nr >> 12) & 0xfff00);
  if (major >= 136 && major <= 143) return `pts/${(major - 136) * 256 + minor}`;
  if (major === 4) return minor < 64 ? `tty${minor}` : `ttyS${minor - 64}`;
  return `${major}:${minor}`;
}

/**
 * Terminal, process group and command of each pid, read from /proc. Starting a
 * ps from this process blocks it while the kernel copies its memory map, which
 * on the devbox under load took 60 ms a time, several times a second.
 */
function fromProc(pids) {
  const out = new Map();
  for (const pid of pids) {
    let stat, cmd;
    try {
      stat = fs.readFileSync(`${PROC()}/${pid}/stat`, 'utf8');
      cmd = fs.readFileSync(`${PROC()}/${pid}/cmdline`, 'utf8');
    } catch { continue; }   // gone
    // pid (comm) state ppid pgrp session tty_nr tpgid …: comm can hold spaces and brackets.
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    out.set(Number(pid), { pgid: Number(f[2]), tpgid: Number(f[5]), tty: ttyName(Number(f[4])), args: cmd.split('\0').filter(Boolean).join(' ') });
  }
  return out;
}

/** Terminal, process group and command of each pid: from /proc, or where there is none (a Mac), from one ps. */
export async function processes(pids) {
  if (fs.existsSync(`${PROC()}/self/stat`)) return fromProc(pids);
  const out = new Map();
  if (!pids.length) return out;
  let text = '';
  try { text = await exec('ps', ['-o', 'pid=,pgid=,tpgid=,tty=,args=', '-p', pids.join(',')]); } catch (err) {
    // ps exits 1 when one of them has gone. Timed out on a loaded box, or failed, it has said nothing about any of
    // them: the look is skipped, rather than every session taken to have ended.
    if (err.code !== 1) throw err;
    text = err.stdout ?? '';
  }
  for (const line of text.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const tty = /^\?+$/.test(m[4]) ? null : m[4].replace(/^\/dev\//, '');
    out.set(Number(m[1]), { pgid: Number(m[2]), tpgid: Number(m[3]), tty, args: m[5] });
  }
  return out;
}

/** Every pane of a tmux server, by pane id. */
const NO_SERVER = /no server running|error connecting to .*\((?:No such file or directory|Connection refused)\)/;
async function panesOf(socket) {
  const out = new Map();
  let text;
  try {
    text = await tmux(socket, ['list-panes', '-a', '-F',
      '#{pane_id}\t#{pane_tty}\t#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_current_command}\t#{session_attached}\t#{pane_title}']);
  } catch (err) {
    // No server there, so no panes. Anything else - timed out, failed on a loaded box - has not said there are none:
    // taken as none, every session lost its pane at once.
    if (NO_SERVER.test(err.message)) return out;
    throw err;
  }
  for (const line of text.split('\n')) {
    const [id, tty, session, win, pane, command, attached, ...title] = line.split('\t');
    if (id) out.set(id, { id, tty: tty.replace(/^\/dev\//, ''), session, target: `${session}:${win}.${pane}`, command, attached: Number(attached) || 0, title: title.join('\t') });
  }
  return out;
}

const SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'fish', 'ksh', 'tcsh', 'csh']);
/** How long a typed message's box has to empty before it is said not to have gone. */
const SENT_WITHIN_MS = 4000;

/* --- driving a pane ----------------------------------------------------------- */

/**
 * Files sent with a message, saved on this machine - the session's - with
 * their paths added to what is typed, so Claude can open them.
 */
function attach(text, files = []) {
  const saved = [], skipped = [];
  for (const f of files ?? []) {
    if (!f.data) { skipped.push({ name: f.name, skipped: f.skipped ?? 'nothing came through' }); continue; }
    const dir = path.join(ensureDataDir(), 'slack-files');
    fs.mkdirSync(dir, { recursive: true });
    const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${String(f.name ?? 'file').replace(/[^\w.-]+/g, '_').slice(-80)}`;
    const p = path.join(dir, name);
    fs.writeFileSync(p, Buffer.from(f.data, 'base64'), { mode: 0o600 });
    saved.push(p);
  }
  if (!saved.length) return { text, skipped };
  const list = saved.length === 1 ? `Attached: ${saved[0]}` : `Attached:\n${saved.map((p) => `- ${p}`).join('\n')}`;
  return { text: text?.trim() ? `${text}\n\n${list}` : list, skipped };
}

// tmux key names a sender may use, besides single printable characters.
const KEY_NAMES = new Map(Object.entries({
  esc: 'Escape', escape: 'Escape', enter: 'Enter', return: 'Enter', tab: 'Tab', 'shift-tab': 'BTab', stab: 'BTab', btab: 'BTab',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right', space: 'Space', bspace: 'BSpace', backspace: 'BSpace',
  delete: 'Delete', del: 'Delete', home: 'Home', end: 'End', pageup: 'PPage', pagedown: 'NPage', pgup: 'PPage', pgdn: 'NPage',
}));
const CTRL_OK = new Set(['a', 'b', 'd', 'e', 'f', 'g', 'k', 'l', 'n', 'o', 'p', 'r', 's', 't', 'u', 'v', 'w', 'y', 'z']);

/**
 * Key names as tmux knows them, from what a person might write. Control keys
 * are allowed except Ctrl-C, which closes Claude Code when pressed twice, and
 * Ctrl-J/M/H/I, which are Enter, Backspace and Tab in disguise.
 */
export function parseKeys(words) {
  const out = [];
  for (const w of words) {
    const lw = w.toLowerCase();
    if (KEY_NAMES.has(lw)) { out.push(KEY_NAMES.get(lw)); continue; }
    const ctrl = lw.match(/^(?:c-|ctrl[-+]|\^)([a-z])$/);
    if (ctrl) {
      if (!CTRL_OK.has(ctrl[1])) throw new Error(`${w} is not sent: ${ctrl[1] === 'c' ? 'Ctrl-C twice closes Claude Code. Use esc to interrupt' : 'not a key Claude Code uses'}`);
      out.push(`C-${ctrl[1]}`);
      continue;
    }
    if ([...w].length === 1 && w !== ';') { out.push(w); continue; }
    throw new Error(`"${w}" is not a key - try: 1, esc, enter, up, down, tab, shift-tab, space, ctrl-o`);
  }
  return out;
}

/**
 * One tmux command line that types `seq` into `pane`, in order: each `{ text }`
 * as it is, each `{ keys }` by name (parseKeys, so never Ctrl-C). tmux takes an
 * argument ending in `;` as the end of a command, dropping the semicolon - and
 * `\;` loses its backslash just as surely - so semicolons at the end of a text
 * are sent as their character code.
 */
export function typing(pane, seq) {
  const args = [];
  const cmd = (...a) => { if (args.length) args.push(';'); args.push('send-keys', '-t', pane, ...a); };
  for (const item of seq) {
    if (typeof item.text === 'string') {
      const semis = item.text.length - item.text.replace(/;+$/, '').length;
      const head = item.text.slice(0, item.text.length - semis);
      if (head) cmd('-l', '--', head);
      if (semis) cmd('-H', ...Array(semis).fill('3b'));
    } else cmd('--', ...parseKeys(item.keys));
  }
  return args;
}

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
const tildeOf = (p) => (p === HOME || p.startsWith(`${HOME}/`) ? `~${p.slice(HOME.length)}` : p);

/** The folders projects are kept in, by custom. */
export const PROJECT_ROOTS = ['Projects', 'projects', 'Code', 'code', 'src', 'dev', 'work', 'repos'].map((n) => path.join(HOME, n));

/**
 * The folder a launch names. A path is taken as it is, from home when it is
 * relative; a bare name is looked for in the folders projects are kept in -
 * ~/Projects and its like, and where the sessions running here work - and
 * then in home. A name found in two places says so, rather than guess.
 */
export function resolveDir(dir, workDirs = []) {
  const d = String(dir).trim().replace(/^~(?=$|\/)/, HOME);
  if (!d) throw new Error('say which folder');
  if (path.isAbsolute(d)) return path.resolve(d);
  const roots = [];
  if (!d.includes('/')) {
    // Where sessions here work first, the most used first: that is the path
    // they know their projects by, even when ~/Projects is a link to it.
    const used = new Map();
    for (const w of workDirs) {
      const parent = w && path.dirname(w);
      if (parent && parent !== HOME && parent !== '/' && !parent.startsWith(os.tmpdir())) used.set(parent, (used.get(parent) ?? 0) + 1);
    }
    roots.push(...[...used].sort((a, b) => b[1] - a[1]).map(([r]) => r));
    roots.push(...PROJECT_ROOTS);
  }
  const found = new Map();   // real path -> as found
  for (const r of roots) {
    const p = path.join(r, d);
    if (isDir(p) && !found.has(real(p))) found.set(real(p), p);
  }
  if (found.size > 1) throw new Error(`there is a ${dir} in more than one place: ${[...found.values()].map(tildeOf).join(', ')} - say which`);
  if (found.size === 1) return [...found.values()][0];
  const inHome = path.join(HOME, d);
  if (isDir(inHome)) return inHome;
  throw new Error(roots.length ? `no folder called ${dir} in ${[...new Set(roots.filter(isDir).map(tildeOf))].join(', ') || '~'}, or in ~` : `${tildeOf(inHome)} does not exist`);
}

/** Every provider's running sessions: pid -> { provider, agent, s }, `s` as its `running` tells it. */
function registered(fresh = false) {
  const out = new Map();
  for (const p of DRIVEN) for (const [pid, s] of p.session.running(fresh)) out.set(pid, { provider: p.id, agent: p.session, s });
  return out;
}

export function startPanes({ onSessions = () => {}, onItems = () => {}, onFirst = () => {} } = {}) {
  const live = new Map();       // pid -> session as last seen
  const reads = new Map();      // session id -> { path, offset, partial, state }
  const launched = new Map();   // pane id -> { prompt, at }: to type once Claude is up there
  const made = new Map();       // pane id -> { at, provider } of those this made: only they may be closed with the agent still in them
  const unseen = new Set();     // sessions first seen before they had a transcript
  const watching = Date.now();
  let placedAt = 0, placing = null, places = new Map();
  let last = '', stopped = false, ticking = false, looked = false;

  const d = db();
  const captured = capturer();
  const getRead = d.prepare('SELECT path, offset FROM pane_reads WHERE session_id = ?');
  const putRead = d.prepare(`INSERT INTO pane_reads (session_id, path, offset, at) VALUES (?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET path = excluded.path, offset = excluded.offset, at = excluded.at`);
  const dirty = new Set();

  /** Which pane each registered process is in, and whether it is that pane's foreground program. */
  async function place(entries) {
    const procs = await processes(entries.map((e) => e.s.pid));
    const sockets = new Map();
    const out = new Map();
    for (const e of entries) {
      const p = procs.get(e.s.pid);
      // A process with no terminal is a run with no one at it, wherever it registered.
      if (!p?.tty || e.agent.headless(p.args)) continue;
      const { pane } = e.s;
      let where = { tty: p.tty, controllable: false, why: 'not in tmux' };
      if (pane) {
        const socket = await tmuxSocket(e.s.pid);
        if (!sockets.has(socket)) sockets.set(socket, await panesOf(socket));
        const tp = sockets.get(socket).get(pane);
        if (!tp) where = { ...where, why: 'its tmux pane is gone' };
        else if (tp.tty !== p.tty) where = { ...where, why: 'it is not running in its tmux pane' };
        else {
          where = {
            ...where, socket, pane, tmux: tp.session, target: tp.target,
            says: e.agent.titled?.(tp.title) ?? null,
            controllable: p.pgid === p.tpgid, why: p.pgid === p.tpgid ? null : 'something else has its pane',
          };
        }
      }
      out.set(e.s.pid, where);
    }
    return out;
  }

  function session(e, where) {
    const r = reads.get(e.s.sessionId);
    const prev = live.get(e.s.pid);
    // What its title says holds from when it first did.
    const told = where.says ? { ...where.says, statusAt: prev?.status === where.says.status ? prev.statusAt : Date.now() } : e.s;
    return {
      provider: e.provider, sessionId: e.s.sessionId, pid: e.s.pid, cwd: r?.state.cwd ?? e.s.cwd, home: e.s.cwd, name: e.s.name,
      title: r?.state.title ?? null, profile: e.s.profile,
      status: told.status, waitingFor: told.waitingFor,
      statusAt: told.statusAt, startedAt: e.s.startedAt, version: e.s.version,
      tmux: where.tmux ?? null, target: where.target ?? null, pane: where.pane ?? null, socket: where.socket ?? null,
      controllable: where.controllable, why: where.why,
      turnTools: r?.state.turnTools ?? 0, lastTool: r?.state.lastTool ?? null, said: r?.state.said ?? null,
    };
  }

  /**
   * Is this transcript the session's own, begun while it ran - rather than a
   * conversation it resumed? A new one is read from its start; an old one
   * shows only its last exchange, for context.
   */
  function begunNow(p, { agent, s }) {
    if (unseen.has(s.sessionId)) return true;   // it had none when the session was first seen
    let head = '';
    try {
      const fd = fs.openSync(p, 'r');
      try { const b = Buffer.alloc(16384); head = b.subarray(0, fs.readSync(fd, b, 0, b.length, 0)).toString('utf8'); } finally { fs.closeSync(fd); }
    } catch { return false; }
    // Begun since this started watching, by this process: anything older is
    // history, however recently the process itself started.
    for (const line of head.split('\n').slice(0, 20)) {
      let t;
      try { t = agent.when(JSON.parse(line)); } catch { continue; }
      if (t) return t >= watching && t >= (s.startedAt ?? Infinity) - 60_000;
    }
    return false;
  }

  /**
   * What a transcript said of itself before `end` - its title, and the folder
   * it works in. A read resumed from where it left off starts after both.
   */
  function lookBack(agent, p, end, state) {
    const start = Math.max(0, end - BACKFILL_BYTES);
    let text = '';
    try {
      const fd = fs.openSync(p, 'r');
      try { const b = Buffer.alloc(end - start); text = b.subarray(0, fs.readSync(fd, b, 0, b.length, start)).toString('utf8'); } finally { fs.closeSync(fd); }
    } catch { return; }
    agent.before(text, state);
  }

  /** Read what a session's transcript gained, as conversation items. */
  function read(e) {
    const { agent, provider, s } = e;
    let r = reads.get(s.sessionId);
    if (!r) {
      const p = agent.transcript(s, s.cwd);
      if (!p) { unseen.add(s.sessionId); return []; }
      const saved = getRead.get(s.sessionId);
      r = { provider, path: p, offset: 0, partial: '', state: { tools: [], turnTools: 0, title: null }, backfill: false };
      let size = 0;
      try { size = fs.statSync(p).size; } catch { return []; }
      if (saved?.path === p && saved.offset <= size) { r.offset = saved.offset; lookBack(agent, p, r.offset, r.state); }
      else if (!begunNow(p, e)) { r.offset = Math.max(0, size - BACKFILL_BYTES); r.backfill = true; }
      unseen.delete(s.sessionId);
      if (size - r.offset > CATCH_UP_BYTES) { r.offset = size - BACKFILL_BYTES; r.skipped = true; }
      // Start on a line boundary, and know the title from before it.
      if (r.offset > 0) r.partial = null;
      reads.set(s.sessionId, r);
    }
    let size;
    try { size = fs.statSync(r.path).size; } catch { return []; }
    if (size < r.offset) { r.offset = 0; r.partial = ''; }   // rewritten from scratch
    if (size === r.offset) return [];
    const fd = fs.openSync(r.path, 'r');
    let chunk;
    try {
      const len = Math.min(size - r.offset, CATCH_UP_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, r.offset);
      // Only whole lines: a line still being written is read next time.
      const lastNl = buf.lastIndexOf(10);
      if (lastNl < 0) return [];
      chunk = buf.subarray(0, lastNl + 1).toString('utf8');
      r.offset += lastNl + 1;
    } finally { fs.closeSync(fd); }
    let lines = chunk.split('\n');
    if (r.partial === null) { lines = lines.slice(1); r.partial = ''; }   // began mid-line
    let items = [];
    for (const line of lines) {
      if (!line.startsWith('{')) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      items.push(...agent.read(entry, r.state));
    }
    dirty.add(s.sessionId);
    if (r.backfill) {
      // A session seen for the first time: only its last exchange, for context.
      r.backfill = false;
      const lastPrompt = items.findLastIndex((i) => i.kind === 'prompt' && !i.command);
      const lastText = items.findLastIndex((i) => i.kind === 'text');
      items = [items[lastPrompt], lastText > lastPrompt ? items[lastText] : null].filter(Boolean).map((i) => ({ ...i, backfill: true, tools: [] }));
    } else if (items.length > CATCH_UP_ITEMS || r.skipped) {
      const dropped = items.length - CATCH_UP_ITEMS;
      items = items.slice(-CATCH_UP_ITEMS);
      if (dropped > 0 || r.skipped) items.unshift({ kind: 'note', text: `${r.skipped ? 'a long stretch' : `${dropped} earlier messages`} not shown - the tracker was not following this session`, at: Date.now() });
      r.skipped = false;
    }
    return items;
  }

  function flushReads() {
    for (const id of dirty) {
      const r = reads.get(id);
      if (r) try { putRead.run(id, r.path, r.offset, Date.now()); } catch { /* next time */ }
    }
    dirty.clear();
  }

  async function tick() {
    if (ticking || stopped) return;
    ticking = true;
    try {
      const entries = registered([...made.keys()].some((p) => ![...live.values()].some((x) => x.pane === p) && Date.now() - made.get(p).at < 2 * 60_000));
      const pids = [...entries.keys()].sort().join(',');
      // One whose title tells when it stops to ask is looked at as often as the rest say so themselves.
      const titles = [...entries.values()].some((e) => e.agent.titled && (e.s.status !== 'idle' || live.get(e.s.pid)?.status === 'waiting'));
      if (titles || pids !== placing || Date.now() - placedAt > PLACE_MS) {
        places = await place([...entries.values()]);
        placing = pids; placedAt = Date.now();
      }
      const now = new Map();
      const said = [];
      for (const [pid, e] of entries) {
        const where = places.get(pid);
        if (!where) continue;
        const items = read(e);
        const prev = live.get(pid);
        const s = session(e, where);
        // A turn that ended on tool calls, with nothing written after them.
        if (prev?.status === 'busy' && s.status !== 'busy' && reads.get(s.sessionId)?.state.tools.length) {
          const st = reads.get(s.sessionId).state;
          items.push({ kind: 'tools', tools: st.tools, at: Date.now() });
          st.tools = [];
        }
        if (items.length) said.push([s.sessionId, items]);
        now.set(pid, s);
      }
      live.clear();
      for (const [pid, s] of now) live.set(pid, s);
      for (const [pane, l] of launched) {
        const s = [...live.values()].find((x) => x.pane === pane && onServer(x, l));
        if (s?.controllable && s.status === 'idle') {
          launched.delete(pane);
          onFirst(pane);
          check(s.sessionId).then((x) => type(x, l.prompt)).catch(() => {});
        } else if (Date.now() - l.at > 10 * 60_000) launched.delete(pane);
      }
      // Sessions first: what they said belongs to a session already known.
      const list = [...live.values()];
      const sig = JSON.stringify(list.map(({ statusAt, ...rest }) => rest));
      looked = true;
      if (sig !== last) { last = sig; onSessions(list); }
      for (const [id, items] of said) onItems(id, items);
      if (dirty.size) flushReads();
    } finally {
      ticking = false;
    }
  }

  const timer = setInterval(() => { tick().catch(() => {}); }, TICK_MS);
  timer.unref?.();
  tick().catch(() => {});

  /* --- acting on a session ---------------------------------------------- */

  const bySession = (id) => [...live.values()].find((s) => s.sessionId === id) ?? null;

  /**
   * The session as last looked at, for reading its screen. Reading needs no
   * fresh check, only typing does: one went with every screen, and with every
   * waiting session listed, a ps and a tmux each.
   */
  function seen(id) {
    const s = bySession(id);
    if (!s) throw new Error('that session is not running any more');
    if (!s.controllable) throw new Error(`can't type into it: ${s.why ?? 'it is not in a terminal'}`);
    return s;
  }

  /**
   * The session, freshly checked: still registered, still in its pane, still
   * that pane's foreground program. Throws, saying why, if anything is off.
   */
  async function check(id) {
    const s = bySession(id);
    if (!s) throw new Error('that session is not running any more');
    const entries = registered();
    const e = entries.get(s.pid);
    if (!e || e.s.sessionId !== id) throw new Error('that session is not running any more');
    const where = (await place([e])).get(s.pid);
    if (!where?.controllable) throw new Error(`can't type into it: ${where?.why ?? 'it is not in a terminal'}`);
    return session(e, where);
  }

  // `--` before what is sent: a message starting with "-" is not an option of tmux's.
  const send = (s, keys) => tmux(s.socket, ['send-keys', '-t', s.pane, '--', ...keys]);
  const capture = (s, colours = false) => captured(s.socket, s.pane, colours);
  const literal = (socket, pane, text) => tmux(socket, typing(pane, [{ text }]));

  const agentOf = (s) => driverOf(s.provider);

  /** Empty the input box without pressing anything that could interrupt or exit. */
  async function clearInput(s) {
    let was = null;
    for (let round = 0; round < 12; round++) {
      const box = agentOf(s).inputBox(await capture(s, true));
      if (!box?.text) return was;
      was ??= box.text;
      await send(s, agentOf(s).clearKeys);
      await sleep(120);
    }
    throw new Error('its input box has text in it that would not clear');
  }

  async function type(s, text) {
    text = String(text).replace(/\r\n?/g, '\n').replace(/\t/g, '    ').replace(/\n+$/, '');
    if (!text.trim()) throw new Error('nothing to type');
    // A prompt is answered on purpose - a choice, or Esc - and never by a
    // message that happens to arrive while it is open: that is left unsent.
    if (s.status === 'waiting') return { waiting: s.waitingFor ?? 'input', sent: false };
    const cleared = await clearInput(s);
    s = await check(s.sessionId);
    if (text.includes('\n') || agentOf(s).pasted) {
      const buf = `ct-${process.pid}-${Date.now()}`;
      await tmux(s.socket, ['load-buffer', '-b', buf, '-'], { input: text });
      // Bracketed, so the lines stay one message; and with newlines left as
      // they are, so even unbracketed, no line is sent as if Enter were pressed.
      await tmux(s.socket, ['paste-buffer', '-p', '-r', '-d', '-b', buf, '-t', s.pane]);
    } else {
      await literal(s.socket, s.pane, text);
    }
    await sleep(150 + Math.min(1500, text.length / 10));
    await send(s, ['Enter']);
    return { cleared, sent: await boxEmpties(s) };
  }

  // A terminal on it touched this lately: someone may be reading what it says, about to answer.
  const AWAY_MS = 5 * 60_000;
  /** Whether someone may be at it: something in its input box, or a terminal showing it used in the last minutes. */
  async function used(s) {
    if (agentOf(s).inputBox(await capture(s, true))?.text) return true;
    const at = (await tmux(s.socket, ['list-clients', '-t', `=${s.tmux}`, '-F', '#{client_activity}'])).split('\n').map(Number);
    return at.some((t) => t && Date.now() - t * 1000 < AWAY_MS);
  }

  /** Tell a session to exit, in its own words, unless someone is at it. One that offers something at its limit is left with no answer first. */
  async function end(s, text) {
    if (await used(s)) throw new Error('someone is typing in it');
    if (!agentOf(s).inputBox(await capture(s, true))) {
      await send(s, parseKeys(agentOf(s).interruptKeys));
      await sleep(500);
      s = await check(s.sessionId);
      if (!agentOf(s).inputBox(await capture(s, true))) throw new Error('it shows no input box to tell it to exit in');
    }
    return type(s, text);
  }

  /**
   * Sent once its input box is empty. Claude Code can take a while to draw
   * that: one using 3 GB had taken a message but still showed it in its
   * box 400 ms later. So it is looked at again, for a few seconds, before
   * saying the message is still there.
   */
  async function boxEmpties(s, within = SENT_WITHIN_MS) {
    const until = Date.now() + within;
    await sleep(400);
    for (;;) {
      const box = agentOf(s).inputBox(await capture(s, true).catch(() => ''));
      if (!box?.text) return true;
      if (Date.now() >= until) return false;
      await sleep(250);
    }
  }

  /**
   * Start a provider's agent in a new tmux session in `dir`, through a shell, so
   * whatever the shell sets up for its command applies. A prompt is typed once it is ready.
   */
  async function launch({ dir, provider = null, prompt, name: wanted = null, model = null, effort = null, skipPermissions = false, env = null, tag = null, socket: on, writes = false, asks = false }) {
    const starting = await toStart(provider);
    const { id, session: agent } = starting;
    await checkReady(starting);
    // Typed into a shell: a model is a bare name, nothing else.
    if (model != null && !/^[A-Za-z0-9._[\]-]{1,64}$/.test(model)) throw new Error(`${model} is not a model name`);
    if (effort != null && !/^[A-Za-z0-9_-]{1,32}$/.test(effort)) throw new Error(`${effort} is not an effort level`);
    const full = resolveDir(dir, [...live.values()].map((s) => s.cwd));
    let st;
    try { st = fs.statSync(full); } catch { throw new Error(`${dir} does not exist`); }
    if (!st.isDirectory()) throw new Error(`${dir} is not a directory`);
    const why = writes ? await whyReadOnly(starting, { dir: full, model, effort, asks }) : null;
    if (why) throw Object.assign(new Error(`${agent.who} can only read there: ${why}`), { status: 409 });
    let typed = agent.start({ model, effort, skipPermissions, dir: full, ...(writes ? { writes, asks } : {}), ...(agent.board && isOn(projectOf(fs.realpathSync(full))) ? { board: true } : {}) });
    if (env && Object.keys(env).length) typed = withEnv(env, typed);
    // On the tmux server the sessions here already use.
    let socket = on !== undefined ? on : [...live.values()].find((s) => s.pane)?.socket ?? null;
    let names = new Set();
    try { names = new Set((await tmux(socket, ['list-sessions', '-F', '#{session_name}'])).split('\n')); } catch { /* no server yet */ }
    const base = String(wanted ?? path.basename(full)).replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40) || agent.program;
    let name = base;
    for (let i = 2; names.has(name); i++) name = `${base}-${i}`;
    const [pane, at] = (await tmux(socket, ['new-session', '-d', '-s', name, '-c', unexpanded(full), '-P', '-F', '#{pane_id} #{socket_path}',
      // Marked in the same breath, so one started just as the tracker stopped is known when it is back.
      ...(tag ? [';', 'set-option', '-t', `=${name}:`, '@ct_start', tag] : [])])).trim().split(/ (.*)/);
    socket ??= at || null;   // the default server, by the path its sessions name it by
    await sleep(300);
    await literal(socket, pane, typed);
    await tmux(socket, ['send-keys', '-t', pane, 'Enter']);
    if (prompt?.trim()) launched.set(pane, { prompt, socket, at: Date.now() });
    made.set(pane, { at: Date.now(), provider: id });
    for (const [p, m] of made) if (Date.now() - m.at > 15 * 60_000) made.delete(p);
    return { provider: id, tmux: name, pane, socket, dir: full, writes: writes || !agent.readOnly };
  }

  /**
   * A command run with variables only it gets - a sign-in token, say - that
   * are never typed, shown or put on a command line. They go in a file only
   * this user can read; the shell reads it into a subshell and deletes it.
   */
  function withEnv(env, typed) {
    for (const [k, v] of Object.entries(env)) {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(k) || /['\n\0]/.test(String(v))) throw new Error(`${k} can't be passed on`);
    }
    const dir = path.join(ensureDataDir(), 'launch-env');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Any a shell never got to read: gone after two minutes.
    for (const f of fs.readdirSync(dir)) {
      try { if (Date.now() - fs.statSync(path.join(dir, f)).mtimeMs > 120_000) fs.unlinkSync(path.join(dir, f)); } catch { /* gone */ }
    }
    const file = path.join(dir, `${crypto.randomBytes(8).toString('hex')}.env`);
    if (file.includes("'")) throw new Error('the data folder\'s path has a quote in it');
    fs.writeFileSync(file, Object.entries(env).map(([k, v]) => `export ${k}='${v}'\n`).join(''), { mode: 0o600 });
    return `(. '${file}'; rm -f '${file}'; ${typed})`;
  }

  /**
   * Close a tmux session its agent has exited from: only when its one pane is
   * back at a shell, so nothing running there is ended with it, and no one
   * has it open to look at.
   */
  async function closeSession({ pane, socket, force = false }) {
    const p = (await panesOf(socket)).get(pane);
    if (!p) return { closed: false };
    if (p.attached) return { closed: false, why: 'someone has it open' };
    // The agent still in it, stopped on a first question: only in a pane this just made, before it began.
    const fresh = force && made.has(pane) && ![...live.values()].some((s) => s.pane === pane);
    if (!SHELLS.has(p.command) && !fresh) throw new Error(`left open: ${p.command} is running in it`);
    const panes = [...(await panesOf(socket)).values()].filter((x) => x.session === p.session);
    if (panes.length > 1) throw new Error('left open: its tmux session has other panes');
    await tmux(socket, ['kill-session', '-t', `=${p.session}`]);
    return { closed: true };
  }

  /**
   * A pane an agent was just launched in, before it has registered: its screen,
   * or keys for its first dialog. `any`: its screen whatever runs there, and
   * whether that is a shell - the agent ended before it began.
   */
  async function earlyPane({ pane, socket, any = false }, agent, keys) {
    const panes = await panesOf(socket);
    const p = panes.get(pane);
    if (!p) throw new Error('that tmux session is gone');
    if (p.command !== agent.program && (keys || !any)) throw new Error(`${agent.who} is not running there (${p.command})`);
    if (keys) await tmux(socket, ['send-keys', '-t', pane, '--', ...keys]);
    return { text: await tmux(socket, ['capture-pane', '-p', '-t', pane]), shell: SHELLS.has(p.command) };
  }

  /**
   * What its pane shows; with `ansi`, also as drawn - colours and all, every row
   * kept - for a console to render. One capture either way: the text is the
   * drawing without its colours.
   */
  async function screen(s, ansi = false) {
    const drawn = await capture(s, ansi);
    const raw = ansi ? stripAnsi(drawn) : drawn;
    const text = raw.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trimEnd();
    const waiting = s.status === 'waiting' || !s.status;
    return { text, options: waiting ? agentOf(s).options(text) : [], dialog: waiting ? agentOf(s).dialog(text) : null, ...(ansi ? { ansi: drawn.replace(/\n$/, '') } : {}) };
  }

  return {
    /** Where a session's transcript is and whose, { path, provider }, once it has been read. */
    transcript: (id) => { const r = reads.get(id); return r ? { path: r.path, provider: r.provider } : null; },
    /** Every session, or null before the first look: an empty list would say they had all ended. */
    sessions: () => (looked ? [...live.values()] : null),
    /** Do something to a session (or a just-launched pane); resolves to what happened. */
    async act(op) {
      if (op.op === 'launch') return launch(op);
      if (op.op === 'close') return closeSession(op);
      if (op.op === 'marked') {
        let text = '';
        try { text = await tmux(op.socket, ['list-panes', '-a', '-F', '#{pane_id}\t#{session_name}\t#{@ct_start}']); } catch (err) {
          if (!NO_SERVER.test(err.message)) throw err;
        }
        const [pane, name] = text.split('\n').map((l) => l.split('\t')).find((l) => l[2] === op.tag) ?? [];
        return pane ? { pane, tmux: name } : null;
      }
      // One started before the tracker was, taken up again as if this had made it.
      if (op.op === 'adopt') {
        made.set(op.pane, { at: op.at, provider: op.provider });
        if (op.prompt) launched.set(op.pane, { prompt: op.prompt, socket: op.socket, at: Date.now() });
        return {};
      }
      if (op.op === 'early') {
        const agent = driverOf(op.provider ?? made.get(op.pane)?.provider);
        const { text: raw, shell } = await earlyPane(op, agent, op.keys ? parseKeys(op.keys) : null);
        const text = raw.replace(/[ \t]+$/gm, '').trimEnd();
        if (shell) return { screen: { text, options: [], dialog: null }, shell };
        return { screen: { text, options: agent.options(text), dialog: agent.dialog(text) }, shell };
      }
      if (op.op === 'screen') return { screen: await screen(seen(op.sessionId), !!op.ansi) };
      const s = await check(op.sessionId);
      switch (op.op) {
        case 'type': {
          const { text, skipped } = attach(op.text, op.files);
          return { ...(await type(s, text)), typed: text, skipped };
        }
        case 'used': return { used: await used(s) };
        case 'end': return end(s, op.text);
        case 'keys': {
          const keys = parseKeys(op.keys);
          await send(s, keys);
          await sleep(500);
          return { screen: await screen(await check(op.sessionId)) };
        }
        // Typed as at its keyboard: everything in one go, in order, and nothing waited for.
        case 'input': await tmux(s.socket, typing(s.pane, op.seq)); return { ok: true };
        default: throw new Error(`unknown action ${op.op}`);
      }
    },
    tick,
    stop() {
      stopped = true;
      clearInterval(timer);
      if (dirty.size) flushReads();
    },
  };
}
