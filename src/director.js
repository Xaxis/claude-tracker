import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { DATA_DIR, HOME, ensureDataDir } from './paths.js';
import { db, getMeta, setMeta } from './db.js';
import { onServer, parseKeys } from './panes.js';
import { checkChoices, checkReady, COMMANDS, driverOf, providerIdOf, startable, toStart, whoIs } from './providers/index.js';
import { startTurns } from './turns.js';
import { checkPriority } from './machine.js';
import { ownerLines } from './prompts.js';
import { outcomesSince } from './outcomes.js';
import { setFallback } from './fallback.js';
import { board, boardFor, boardState, entriesSince, sessionActor } from './board.js';

/**
 * The director's hands: a local API through which a service on this machine
 * starts, reads, types into and stops Claude Code sessions, and hears what
 * they do. It answers only over loopback, to a key kept readable by this user
 * alone, and never to a web page: any request with an Origin is refused.
 *
 * It may write only to sessions it started or the owner handed it (`;director`
 * in a session's thread; `;mine` takes it back). Everything it types or
 * presses goes through the Slack bridge, so it shows in that session's thread
 * as the director's and is held for an open prompt as a Slack reply is. With
 * no Slack to show it in, it does nothing. `director pause` in the channel
 * refuses every write until `director resume`.
 *
 * The owner has a key of their own, for Overlook, which acts for the owner
 * through the service the director runs beside it, from what the owner does
 * on its signed-in pages. With it: any session here may be typed into,
 * pressed, stopped, handed to the director or taken back, and a session is
 * started as `new <folder>` starts one from Slack, in the owner's own profile.
 * Its writes are not held by `director pause`, need no Slack, and show in a
 * session's thread as the owner's, from Overlook, when Slack is set up. It
 * also sets the owner's priorities for the shared CPU pool, and which waiting
 * job runs next, as the dashboard's Machine panel does, here or on a synced
 * machine. The director's key does none of this.
 *
 * The owner's key also reaches the machines this one syncs with: their
 * sessions are listed beside these, and shown, typed into and started there by
 * the director on that machine, asked over the sync link (`console` below).
 * One whose thread comes through the Slack here is typed into through it, as a
 * reply in that thread is.
 */

export const KEY_FILE = path.join(DATA_DIR, 'director.key');
export const OWNER_KEY_FILE = path.join(DATA_DIR, 'owner.key');
/**
 * The accounts it may start sessions on, if any: each a Claude subscription
 * of its own, never the owner's. `{ "accounts": { "<name>": { "env": file
 * holding CLAUDE_CODE_OAUTH_TOKEN=…, "profile": its own Claude Code profile
 * folder } } }`. Once any is named, every session it starts says which.
 */
export const CONFIG_FILE = path.join(DATA_DIR, 'director.json');
const KEEP_MS = 7 * 24 * 3600e3;
// Minutes idle, each said once a stretch (a test says sooner).
const IDLE_AT = (process.env.CLAUDE_TRACKER_DIRECTOR_IDLE ?? '10,60').split(',').map(Number).filter((n) => n > 0);
const CONTEXT_AT = [70, 85];      // percent of the way to auto-compact, each said once
// How often idle stretches and context use are looked at: each look works out every session's account and context.
const WATCH_MS = Math.min(30_000, Math.max(1000, (Math.min(...IDLE_AT) * 60_000) / 4));
const BODY_MAX = 256 * 1024;
// What the owner types at a keyboard in one go.
const INPUT_ITEMS = 50, INPUT_CHARS = 4000;
// How long a synced machine has to list its sessions, before the list goes without them.
const LIST_MS = 6000;
// How long a synced machine has to read its transcripts for what the owner typed: a pass reads at most 256 MB.
const PROMPTS_MS = 90_000;
// How long a session listed on a synced machine is remembered as there, so what is done to it goes straight there.
const ELSEWHERE_KEEP_MS = 24 * 3600e3;
// What a session outside tmux shows for a screen: its last turns, lines as wide as a terminal's, and at most so many.
const SCREEN_TURNS = 2, SCREEN_COLS = 80, SCREEN_LINES = 60;
// Seconds a start waits for Claude to come up, and after which one still not up is given up (a test says sooner).
const LAUNCH_S = (process.env.CLAUDE_TRACKER_DIRECTOR_LAUNCH_S || '30,600').split(',').map(Number);
const LAUNCH_WAIT_MS = (LAUNCH_S[0] > 0 ? LAUNCH_S[0] : 30) * 1000;
const LAUNCH_GIVE_UP_MS = LAUNCH_S[1] > 0 ? LAUNCH_S[1] * 1000 : LAUNCH_WAIT_MS * 20;

const clip = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };

/** Text as a terminal of SCREEN_COLS shows it: each line wrapped at a space where there is one. */
function wrap(text, lead = '') {
  const out = [];
  String(text ?? '').split('\n').forEach((para, i) => {
    let line = `${i ? ' '.repeat(lead.length) : lead}${para.trimEnd()}`;
    while (line.length > SCREEN_COLS) {
      const cut = line.lastIndexOf(' ', SCREEN_COLS);
      const at = cut > lead.length + 10 ? cut : SCREEN_COLS;
      out.push(line.slice(0, at).trimEnd());
      line = ' '.repeat(lead.length) + line.slice(at).trimStart();
    }
    out.push(line);
  });
  return out;
}

/**
 * Turns as Claude Code's terminal shows them - each prompt, the tools it used,
 * what it said - for a session with no terminal to read. The newest is at the
 * foot, as on a screen, and only the last SCREEN_LINES are kept.
 */
function asScreen(turns, ansi = false) {
  const lines = [];
  for (const t of turns) {
    if (lines.length) lines.push('');
    if (t.prompt) lines.push(...wrap(t.prompt, '> ').slice(0, 8), '');
    const tools = t.tools ?? [];
    if (tools.length > 8) lines.push(`  … ${tools.length - 8} more`);
    for (const x of tools.slice(-8)) lines.push(...wrap(clip(`${x.verb} ${x.what ?? ''}`, SCREEN_COLS * 2), '⏺ '));
    if (t.answer) lines.push(...wrap(t.answer, '⏺ '));
    if (t.error) lines.push(`  ⎿ ${t.error.kind ?? 'error'}`);
    if (t.interrupted) lines.push('  ⎿ Interrupted');
  }
  const text = (lines.length ? lines.slice(-SCREEN_LINES) : ['(nothing asked yet)']).join('\n');
  return { text, ...(ansi ? { ansi: null } : {}), choices: [], from: 'transcript' };
}

/** A key, made the first time: 64 hex characters in a file only this user can read. */
function keyIn(file) {
  try {
    const k = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(k)) {
      if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
      return k;
    }
  } catch { /* made below */ }
  ensureDataDir();
  const k = crypto.randomBytes(32).toString('hex');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${k}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return k;
}

/** The director's key. */
export const directorKey = () => keyIn(KEY_FILE);
/** The sessions' key: it opens the board and nothing else (board.js). */
export const BOARD_KEY_FILE = path.join(DATA_DIR, 'board.key');
const boardKey = () => keyIn(BOARD_KEY_FILE);
/** The owner's key, for Overlook: never the director's, and never handed to it. */
export const ownerKey = () => keyIn(OWNER_KEY_FILE);

const expand = (p) => path.resolve(String(p).replace(/^~(?=\/|$)/, HOME));
const tilde = (p) => (p.startsWith(`${HOME}/`) ? `~${p.slice(HOME.length)}` : p);
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const accountsOf = () => readJson(CONFIG_FILE)?.accounts ?? {};

/** The profiles its accounts run in: never failed over, as they hold no sign-in of the owner's. */
export function directorProfiles() {
  return Object.values(accountsOf()).map((a) => a?.profile && expand(a.profile)).filter(Boolean);
}

class Refused extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/**
 * `hands`: `sessions()` the sessions here (null before the first look),
 * `act(op)` the panes' actions, `transcript(id)` a session's transcript and whose,
 * `info(id)` its account and context, and `wake()` to have them followed.
 * The bridge is attached once both exist.
 */
/** The first session a provider's index has in a folder since a start there. */
const BEGUN = `SELECT session_id id FROM (SELECT session_id, first_ts, 'claude-code' provider FROM sessions WHERE cwd = $cwd AND first_ts >= $at
    UNION ALL SELECT session_id, first_ts, provider FROM agent_sessions WHERE cwd = $cwd AND first_ts >= $at)
  WHERE provider = $provider ORDER BY first_ts LIMIT 1`;

export function startDirector({ hands, log = () => {} }) {
  const d = db();
  const q = {
    add: d.prepare('INSERT INTO director_events (at, session, kind, detail) VALUES (?, ?, ?, ?)'),
    after: d.prepare('SELECT seq, at, session, kind, detail FROM director_events WHERE seq > ? ORDER BY seq LIMIT ?'),
    // The highest number ever handed out, even if pruned since.
    last: d.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'director_events'"),
    prune: d.prepare('DELETE FROM director_events WHERE at < ?'),
    own: d.prepare('SELECT * FROM director_sessions WHERE session_id = ?'),
    owned: d.prepare('SELECT session_id FROM director_sessions'),
    give: d.prepare(`INSERT INTO director_sessions (session_id, since, how) VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET since = excluded.since, how = excluded.how`),
    take: d.prepare('DELETE FROM director_sessions WHERE session_id = ?'),
    move: d.prepare('UPDATE OR REPLACE director_sessions SET session_id = ? WHERE session_id = ?'),
    start: d.prepare('SELECT * FROM director_starts WHERE ref = ?'),
    moving: d.prepare("SELECT id FROM moves WHERE from_session = ? AND status IN ('stopping', 'starting') ORDER BY at DESC LIMIT 1"),
    movingTold: d.prepare("SELECT 1 FROM director_events WHERE session = ? AND kind = 'exited' AND json_extract(detail, '$.moving') = ?"),
    begin: d.prepare('INSERT INTO director_starts (ref, at, provider, socket, cwd, prompt) VALUES (?, ?, ?, ?, ?, ?)'),
    opened: d.prepare('UPDATE director_starts SET pane = ?, tmux = ?, cwd = ?, profile = ?, socket = ?, writes = ? WHERE ref = ?'),
    cameUp: d.prepare('UPDATE director_starts SET session = ? WHERE ref = ?'),
    firstSaid: d.prepare('UPDATE director_starts SET prompt = NULL WHERE ref = ?'),
    renamed: d.prepare('UPDATE director_starts SET session = ? WHERE session = ?'),
    forget: d.prepare('DELETE FROM director_starts WHERE ref = ?'),
    unfinished: d.prepare('SELECT * FROM director_starts WHERE (session IS NULL OR prompt IS NOT NULL) AND at > ?'),
    oldStarts: d.prepare('DELETE FROM director_starts WHERE at < ?'),
  };
  let bridge = null, fallback = null;
  let wantedAt = 0;   // last asked for anything, by a key or a synced machine: the sessions here are followed for 10 minutes after
  const waiters = new Set();
  const taken = new Map();   // seq -> the Slack message it came from, marked once the director has it

  /* --- events ------------------------------------------------------------ */

  function emit(session, kind, detail = null, from = null) {
    const r = q.add.run(Date.now(), session ?? null, kind, detail ? JSON.stringify(detail) : null);
    if (from) {
      taken.set(Number(r.lastInsertRowid), from);
      if (taken.size > 200) taken.delete(taken.keys().next().value);
    }
    for (const w of waiters) w();
  }

  const row = (e) => ({ seq: e.seq, at: e.at, session: e.session, kind: e.kind, detail: e.detail ? JSON.parse(e.detail) : null });

  async function events(after, wait, res) {
    const last = q.last.get()?.seq ?? 0;
    // Asked from past the end - the database was replaced: start again from where it is.
    if (after > last) return { events: [], next: last };
    let list = q.after.all(after, 200);
    if (!list.length && wait > 0) {
      await new Promise((resolve) => {
        const done = () => { clearTimeout(timer); waiters.delete(done); res.off('close', done); resolve(); };
        const timer = setTimeout(done, wait * 1000);
        waiters.add(done);
        res.on('close', done);   // the director gave up waiting
      });
      list = q.after.all(after, 200);
    }
    // A reply the owner wrote is marked read once the director has taken it.
    for (const e of list) if (taken.has(e.seq)) { bridge?.directorTook(taken.get(e.seq)); taken.delete(e.seq); }
    return { events: list.map(row), next: list.at(-1)?.seq ?? after };
  }

  const pruner = setInterval(() => { try { q.prune.run(Date.now() - KEEP_MS); } catch { /* next hour */ } }, 3600e3);
  pruner.unref?.();
  try { q.prune.run(Date.now() - KEEP_MS); } catch { /* next hour */ }

  /* --- who a session belongs to ------------------------------------------- */

  const owns = (id) => !!q.own.get(id);
  const paused = () => getMeta('director_paused') === '1';

  /* --- what sessions do ---------------------------------------------------- */

  const seen = new Map();      // session id -> what was last seen of it, and what it was told
  const launches = new Map();  // pane -> a session the director started, until it shows up
  const byPane = new Map();    // pane -> the ref it was started for, until it is up and its first message is typed
  const leaving = new Set();   // moves whose first session is seen gone: its `exited` told, or about to be
  let looked = false;

  const percentOf = (c) => (c?.tokens && c?.compactAt ? Math.round((c.tokens / c.compactAt) * 100) : null);
  const levelOf = (pct) => CONTEXT_AT.filter((l) => pct != null && pct >= l).at(-1) ?? 0;
  const over = (status) => status !== 'busy' && status !== 'waiting';

  function sessions(list) {
    const now = Date.now();
    const ids = new Set(list.map((s) => s.sessionId));
    const gone = [...seen.values()].filter((v) => !ids.has(v.s.sessionId));
    if (!looked) {
      // Handed or started before a restart, and ended while it was down: no longer the director's.
      for (const { session_id: id } of q.owned.all()) if (!ids.has(id)) q.take.run(id);
      resumeStarts();
    }
    for (const s of list) {
      let v = seen.get(s.sessionId);
      if (!v) {
        const before = gone.find((g) => g.s.pid === s.pid);
        const begun = s.pane ? launches.get(s.pane) : null, launch = begun && onServer(s, begun) ? begun : null;
        v = {
          s, idleSince: over(s.status) ? (s.statusAt ?? now) : null,
          idleTold: new Set(IDLE_AT.filter((m) => over(s.status) && now - (s.statusAt ?? now) >= m * 60_000)),
          level: levelOf(percentOf(hands.info(s.sessionId)?.context)),
          // Working when first seen: on a turn asked before this was looking.
          prompted: s.status === 'busy' || s.status === 'waiting',
        };
        seen.set(s.sessionId, v);
        if (before) {
          // A /clear: a new conversation in the same process, which stays whoever's it was.
          gone.splice(gone.indexOf(before), 1);
          seen.delete(before.s.sessionId);
          if (owns(before.s.sessionId)) q.move.run(s.sessionId, before.s.sessionId);
          q.renamed.run(s.sessionId, before.s.sessionId);
          emit(before.s.sessionId, 'exited', { replacedBy: s.sessionId });
          emit(s.sessionId, 'started', { cwd: s.cwd, owner: owns(s.sessionId) ? 'director' : 'owner', replaces: before.s.sessionId, tmux: s.tmux, provider: s.provider });
        } else if (launch) {
          cameUp(v, launch);
        } else if (looked) {
          emit(s.sessionId, 'started', { cwd: s.cwd, owner: owns(s.sessionId) ? 'director' : 'owner', tmux: s.tmux, provider: s.provider });
        }
      }
      if (s.pane && byPane.has(s.pane) && onServer(s, q.start.get(byPane.get(s.pane)) ?? {})) q.cameUp.run(s.sessionId, byPane.get(s.pane));
      const prev = v.s;
      v.s = s;
      if (s.status === 'waiting' && prev.status === 'waiting' && prev.waitingFor !== s.waitingFor) v.waitTold = false;   // a prompt after a prompt
      if (s.status === 'waiting' && !v.waitTold) {
        if (!v.waitTimer) v.waitTimer = setTimeout(() => { v.waitTimer = null; waiting(v).catch((err) => log(`director: ${err.message}`)); }, 700);
      } else if (s.status !== 'waiting') v.waitTold = false;
      if (!over(s.status)) { v.busy = true; v.idleSince = null; }
      else if (v.busy) { v.busy = false; soonDone(v); }
      if (over(s.status) && !over(prev.status)) { v.idleSince = now; v.idleTold.clear(); }
      // Its first message, typed once it is up.
      if (v.prompt && s.status === 'idle' && s.controllable) {
        const prompt = v.prompt;
        v.prompt = null;
        firstTyped(s.pane);
        write(s.sessionId, () => bridge.directorType(s.sessionId, prompt)).catch((err) => log(`director: first message for ${s.sessionId}: ${err.message}`));
      }
    }
    for (const v of gone) {
      const id = v.s.sessionId;
      seen.delete(id);
      clearTimeout(v.waitTimer); clearTimeout(v.doneTimer);
      const started = q.own.get(id)?.how === 'started';
      q.take.run(id);
      // Ended to go on with another provider (fallback.js): said with it, so no one starts that work again.
      const moving = q.moving.get(id)?.id;
      if (moving) leaving.add(moving);
      const left = (more) => emit(id, 'exited', moving || more ? { ...more, ...(moving ? { moving } : {}) } : null);
      if (!started || !v.s.pane) { left(); continue; }
      // One it started goes with its tmux session; ended other than by its stop, what it last showed is kept.
      closeAfter(v).then(({ screen, closed }) => {
        left(screen ? { screen } : null);
        if (!v.stopping) {
          bridge?.directorAfter(id, `:robot_face: ${whoIs(v.s.provider)} ended without *the director* stopping it${closed ? ', so its tmux session was closed' : ''}${screen ? `. Its last lines:\n\`\`\`${screen}\`\`\`` : ''}`).catch(() => {});
        }
      });
    }
    looked = true;
  }

  /** One the director started has come up: its own, its first message to type. */
  function cameUp(v, launch) {
    const { s } = v;
    launches.delete(s.pane);
    q.give.run(s.sessionId, Date.now(), 'started');
    emit(s.sessionId, 'started', { cwd: s.cwd, owner: 'director', tmux: s.tmux, provider: s.provider, ...(launch.ref ? { ref: launch.ref } : {}) });
    launch.came = s;
    launch.found?.(s);
    v.prompt = launch.prompt;
    bridge?.directorNote(s.sessionId, `:robot_face: *the director* started this session${launch.prompt ? ': its first message is typed once it is up' : ''}`).catch(() => {});
  }

  /** A start's first message is about to be typed: after a restart it is not typed again. */
  function firstTyped(pane) {
    const ref = byPane.get(pane);
    if (!ref) return;
    q.firstSaid.run(ref);
    if (q.start.get(ref)?.session) byPane.delete(pane);
  }

  /** A session it started, whose agent has exited: its tmux session closed, and, unless it was stopped, the screen it left. */
  async function closeAfter(v) {
    let screen = null, closed = false;
    if (!v.stopping) {
      try {
        const r = await hands.act({ op: 'early', provider: v.s.provider, pane: v.s.pane, socket: v.s.socket, any: true });
        if (r.shell) screen = r.screen.text.split('\n').filter((x) => x.trim()).slice(-12).join('\n').slice(-1500) || null;
      } catch { /* gone already */ }
    }
    try { closed = (await hands.act({ op: 'close', pane: v.s.pane, socket: v.s.socket })).closed; } catch (err) { log(`director: ${v.s.tmux}: ${err.message}`); }
    return { screen, closed };
  }

  /**
   * What a session wrote. A turn quicker than a look at the sessions is
   * never seen working; Claude writing while it is idle ends one all the same.
   */
  function items(id, list) {
    const v = seen.get(id);
    if (!v) return;
    const now = list.filter((i) => !i.backfill);
    if (now.some((i) => i.kind === 'prompt' && !i.command)) v.prompted = true;
    if (over(v.s.status) && now.some((i) => i.kind === 'text' || (i.kind === 'note' && i.text === 'interrupted'))) soonDone(v);
  }

  /** The turn is over, a moment from now: its last words may still be on their way to the transcript. */
  function soonDone(v) {
    clearTimeout(v.doneTimer);
    v.doneTimer = setTimeout(() => {
      if (!over(v.s.status)) return;
      turnDone(v).catch((err) => log(`director: ${err.message}`));
    }, 1500);
    v.doneTimer.unref?.();
  }

  async function waiting(v) {
    if (v.s.status !== 'waiting') return;
    const p = await prompt(v.s);
    if (v.s.status !== 'waiting' || v.waitTold) return;
    v.waitTold = true;
    emit(v.s.sessionId, 'waiting', p);
  }

  /** The prompt on a session's screen, read once its dialog has drawn: as the Slack alert shows it. */
  async function prompt(s, tries = 3) {
    let screen = null;
    for (let i = 0; i < tries && !screen?.dialog; i++) {
      if (i) await new Promise((r) => setTimeout(r, 700));
      try { screen = (await hands.act({ op: 'screen', sessionId: s.sessionId })).screen; } catch { /* said without it */ }
    }
    const dlg = screen?.dialog;
    return {
      title: dlg?.title ?? s.waitingFor ?? 'input',
      text: dlg ? dlg.body.map((l) => l.text).join('\n') : (screen?.text ?? '').split('\n').slice(-16).join('\n').trim(),
      choices: (screen?.options ?? []).map((o, i) => ({ key: String(i + 1), label: o.label })),
    };
  }

  /** A turn asked since it was last said to be done: said done, with its number and how it ended. A slash command is no turn. */
  async function turnDone(v) {
    if (!v.prompted) return;
    v.prompted = false;
    const t = await turnIndex(v.s.sessionId);
    if (!t?.starts.length) return;
    const n = t.starts.length;
    if (v.doneN === n) return;
    v.doneN = n;
    const [turn] = await readTurns(t, n - 1, 1);
    emit(v.s.sessionId, 'turn_done', { n, answerPreview: clip(turn?.answer ?? '', 300), ...(turn?.interrupted ? { interrupted: true } : {}), ...(turn?.error ? { error: turn.error } : {}) });
  }

  /**
   * A start not up yet: still starting, stopped on a question, or ended
   * before it began - with what its screen says. Only a pane back at its
   * shell has ended: one running anything else may be the agent by another name.
   */
  async function examine(l) {
    let r;
    try { r = await hands.act({ op: 'early', provider: l.provider, pane: l.pane, socket: l.socket, any: true }); } catch (err) {
      return /gone/.test(err.message) ? { state: 'gone', why: `its tmux session closed before ${whoIs(l.provider)} started` } : { state: 'starting' };
    }
    const { screen, shell } = r;
    if (shell) {
      const last = screen.text.split('\n').map((x) => x.trim()).filter(Boolean).slice(-6).join(' / ');
      return { state: 'ended', why: `${whoIs(l.provider)} ended before it started${last ? `: ${clip(last, 400)}` : ''}` };
    }
    if (screen.options?.length) {
      const d = screen.dialog;
      const asked = d ? [d.title, ...d.body.slice(0, 3).map((x) => x.text)].join(' ') : screen.text.split('\n').filter(Boolean).slice(-6).join(' / ');
      // On an account's own profile no one is there to answer: the owner does, once, as setting it up did.
      const answer = l.profile ? ` - answer it once in ${tilde(l.profile)}: ${driverOf(l.provider).answerIn(l.profile)}` : '';
      return { state: 'asking', why: `${whoIs(l.provider)} asked something before it started, so it was closed: ${clip(asked, 400)}${answer}` };
    }
    return { state: 'starting' };
  }

  /** A start that will not come up: its pane closed, so nothing is left waiting unseen. */
  async function abandon(l, x) {
    launches.delete(l.pane);
    if (x.state !== 'gone') await hands.act({ op: 'close', pane: l.pane, socket: l.socket, force: x.state !== 'ended' }).catch((err) => log(`director: ${l.tmux}: ${err.message}`));
  }

  /** Starts still not up once their start has answered: given up once they ask, end, or take far too long. */
  function followLaunches() {
    for (const l of launches.values()) {
      if (l.checking || Date.now() - l.at < LAUNCH_WAIT_MS) continue;
      l.checking = true;
      examine(l).then(async (x) => {
        if (launches.get(l.pane) !== l) return;   // it came up meanwhile
        if (x.state === 'starting') {
          if (Date.now() - l.at < LAUNCH_GIVE_UP_MS) return;
          const took = LAUNCH_GIVE_UP_MS < 120_000 ? `${Math.round(LAUNCH_GIVE_UP_MS / 1000)} seconds` : `${Math.round(LAUNCH_GIVE_UP_MS / 60_000)} minutes`;
          x = { state: 'late', why: `${whoIs(l.provider)} was not up after ${took}, so it was closed` };
        }
        await abandon(l, x);
        if (l.ref) { q.forget.run(`director:${l.ref}`); byPane.delete(l.pane); }
        emit(null, 'launch_failed', { tmux: l.tmux, cwd: l.cwd, why: x.why, ...(l.ref ? { ref: l.ref } : {}) });
      }).catch((err) => log(`director: ${l.tmux}: ${err.message}`)).finally(() => { l.checking = false; });
    }
  }

  // Idle stretches and context use change without a session's list changing.
  const watch = setInterval(() => {
    followLaunches();
    const now = Date.now();
    for (const v of seen.values()) {
      if (v.idleSince) {
        for (const m of IDLE_AT) {
          if (v.idleTold.has(m) || now - v.idleSince < m * 60_000) continue;
          v.idleTold.add(m);
          emit(v.s.sessionId, 'idle', { minutes: m });
        }
      }
      const pct = percentOf(hands.info(v.s.sessionId)?.context);
      if (pct == null) continue;
      const level = levelOf(pct);
      if (level > v.level) emit(v.s.sessionId, 'context_high', { percent: pct });
      // Compacted or cleared: it can fill again, and be said again.
      v.level = pct < 50 ? 0 : Math.max(level, v.level);
    }
  }, WATCH_MS);
  watch.unref?.();

  /* --- turns, from the transcript ---------------------------------------------- */

  const turns = startTurns();
  /** Where each turn of a session's transcript starts, caught up with it (turns.js); null before it has one. */
  async function turnIndex(id) {
    const p = hands.transcript(id);
    return p ? turns.index(id, p.path, driverOf(p.provider)) : null;
  }
  /** Turns `from` (0-based) on, at most `limit`: what was asked, what it did, and what it said last. */
  const readTurns = (t, from, limit) => turns.read(t, from, limit);

  /* --- acting ------------------------------------------------------------------ */

  /** A write, if the director may make one now. The owner may always make one. */
  async function write(id, fn, as = 'director') {
    if (as === 'owner') return fn();
    if (paused()) throw new Refused(409, 'the owner paused the director from Slack (`director resume` there lets it carry on)');
    if (!bridge?.directorReady()) throw new Refused(409, 'Slack is not set up here, and nothing the director does may go unseen');
    if (!owns(id)) throw new Refused(403, 'not the director\'s session: it can write only to ones it started, or the owner handed it with `;director`');
    return fn();
  }

  /**
   * What a session on one of its accounts starts with, { env, profile }, as its
   * provider signs one in. Refused, saying what to do, until the account is ready.
   */
  function accountFor(name, provider) {
    const accounts = accountsOf();
    const names = Object.keys(accounts);
    if (name == null) {
      if (names.length) throw new Refused(400, `account: say which - ${names.join(', ')}`);
      return null;
    }
    const a = accounts[String(name)];
    if (!a) throw new Refused(400, names.length ? `account: one of ${names.join(', ')}` : `account: none is set up in ${tilde(CONFIG_FILE)}`);
    if (!a.env || !a.profile) throw new Refused(409, `account ${name} needs an env file and a profile in ${tilde(CONFIG_FILE)}`);
    const envFile = expand(a.env), profile = expand(a.profile);
    if (!provider.session.account) throw new Refused(409, `account ${name}: ${provider.label} can't be started on a set-up account`);
    try { return { env: provider.session.account(name, { envFile, profile }), profile }; } catch (err) { throw new Refused(409, err.message); }
  }

  /* --- a start asked for by name -------------------------------------------------- */

  const START_KEEP_MS = 30 * 24 * 3600e3, START_FRESH_MS = 30 * 60_000;
  const starting = new Map();   // key -> the start or recall under way for it

  /**
   * Start a session for `ref`, the asker's own name for the work, or give back
   * the one already started for it: asked again because its answer was lost,
   * from two places at once, or after the tracker restarted. It is written
   * down before anything is started, and the tmux session carries the ref's
   * mark, so there is no moment at which a second could be. One that ended is
   * given back as ended: a new attempt is a new ref. A start that failed
   * before the agent was up is forgotten, and may be asked for again.
   */
  function startOnce(as, ref, body, start, on = null) {
    if (ref == null) return start(body, null);
    const key = `${as}:${str(ref, 'ref', 200)}`;
    if (starting.has(key)) return starting.get(key);
    const p = (async () => {
      const all = await list(true);
      const had = q.start.get(key);
      const back = had && await recall(as, had);
      if (back) return { ...back, ...(had.writes == null ? {} : { writes: !!had.writes }), ref, again: true };
      q.oldStarts.run(Date.now() - START_KEEP_MS);
      q.forget.run(key);
      const provider = (await providerFor(body)).id;
      const socket = on ?? all.find((s) => s.pane)?.socket ?? null;
      const prompt = typeof body.prompt === 'string' && body.prompt.trim() ? body.prompt : null;
      q.begin.run(key, Date.now(), provider, socket, String(body.cwd ?? ''), prompt);
      try {
        return { ...(await start(body, { ref, key, socket, tag: tagOf(key) })), ref };
      } catch (err) {
        // Nothing left of it: forgotten. Otherwise asking again finds what there is.
        const row = q.start.get(key);
        if (row && !row.session && !(await hands.act({ op: 'marked', socket, tag: tagOf(key) }).catch(() => true))) q.forget.run(key);
        throw err;
      }
    })().finally(() => starting.delete(key));
    starting.set(key, p);
    return p;
  }
  const tagOf = (key) => crypto.createHash('sha256').update(key).digest('hex').slice(0, 24);

  /** Its pane is open: kept, so it is followed after a restart too. */
  function opened(once, r, profile = null) {
    if (!once) return;
    q.opened.run(r.pane, r.tmux, r.dir, profile, r.socket, Number(r.writes), once.key);
    byPane.set(r.pane, once.key);
  }

  /** What became of the start kept for a ref; null when no session came of it, so it may be started. */
  async function recall(as, row) {
    const running = (hands.sessions() ?? []).find((s) => s.sessionId === row.session);
    const mark = running ? null : await hands.act({ op: 'marked', socket: row.socket, tag: tagOf(row.ref) });
    const s = running ?? (mark && (hands.sessions() ?? []).find((x) => x.pane === mark.pane && onServer(x, row)));
    if (s) {
      if (s.sessionId !== row.session) q.cameUp.run(s.sessionId, row.ref);
      return { id: s.sessionId, tmux: s.tmux, cwd: row.cwd, ...(as === 'owner' ? { pane: s.pane } : {}), state: (await describe(s)).state };
    }
    // Up and over while the tracker was down: what it said there is all that is left of it.
    const id = row.session ?? (row.pane && d.prepare(BEGUN).get({ cwd: row.cwd, at: row.at, provider: row.provider })?.id);
    if (id) return { id, tmux: row.tmux, cwd: row.cwd, ...(as === 'owner' ? { pane: row.pane } : {}), state: 'ended' };
    if (!mark) return null;
    // Its tmux session is there and nothing is up in it.
    const l = followed(as, { ...row, pane: mark.pane, tmux: mark.tmux });
    const at = { id: null, tmux: mark.tmux, cwd: row.cwd };
    if (as === 'owner') {
      const x = await settled(l, await early(l));
      if (x.state === 'ended') return null;
      if (x.state === 'asking') return { ...at, pane: mark.pane, state: 'starting', asks: { text: x.text, choices: x.choices } };
      return { ...at, pane: mark.pane, state: 'starting', pending: 'not up yet: GET /launches/<pane> says how it is getting on' };
    }
    const x = await examine(l);
    if (x.state === 'starting') return { ...at, state: 'starting', pending: 'not up yet: its id comes with the started event, or launch_failed says why not' };
    await abandon(l, x);
    byPane.delete(mark.pane);
    return null;
  }

  /** A start of before a restart, followed again as it was. */
  function followed(as, row) {
    const ref = row.ref.slice(as.length + 1);
    if (byPane.get(row.pane) !== row.ref) {
      byPane.set(row.pane, row.ref);
      hands.act({ op: 'adopt', provider: row.provider, pane: row.pane, socket: row.socket, at: row.at, prompt: as === 'owner' ? row.prompt : null }).catch((err) => log(`start ${row.tmux}: ${err.message}`));
    }
    const l = { provider: row.provider, pane: row.pane, socket: row.socket, tmux: row.tmux, cwd: row.cwd, at: row.at };
    if (as === 'owner') { if (!ownerLaunches.has(row.pane)) ownerLaunches.set(row.pane, l); return ownerLaunches.get(row.pane); }
    if (!launches.has(row.pane)) launches.set(row.pane, { ...l, ref, prompt: row.prompt, profile: row.profile, checking: false });
    return launches.get(row.pane);
  }

  /** At the first look after a restart: starts not up, or not yet given their first message, go on from there. */
  function resumeStarts() {
    for (const row of q.unfinished.all(Date.now() - START_FRESH_MS)) {
      if (starting.has(row.ref)) continue;
      hands.act({ op: 'marked', socket: row.socket, tag: tagOf(row.ref) }).then((mark) => {
        if (!mark) return;
        const as = row.ref.split(':', 1)[0];
        q.opened.run(mark.pane, mark.tmux, row.cwd, row.profile, row.socket, row.writes, row.ref);
        const l = followed(as, { ...row, ...mark });
        const v = [...seen.values()].find((x) => x.s.pane === mark.pane && onServer(x.s, row));
        if (!v) return;
        q.cameUp.run(v.s.sessionId, row.ref);
        if (as === 'director' && !row.session) cameUp(v, l);
        else if (as === 'director') { launches.delete(mark.pane); v.prompt = row.prompt; }
        else ownerLaunches.delete(mark.pane);
        if (!row.prompt) byPane.delete(mark.pane);
      }).catch((err) => log(`start ${row.ref}: ${err.message}`));
    }
  }

  /** The provider a start names; unsaid, the only one signed in here that can do more than read. Refused, saying what to do, when it is not. */
  async function providerFor(body) {
    let provider;
    try { provider = await toStart(body.provider ?? null); } catch (err) { throw new Refused(400, err.message); }
    try { await checkReady(provider); } catch (err) { throw new Refused(409, err.message); }
    return provider;
  }

  /** Whether a start has to be able to write: refused, not started only to read, where its provider can't be let. */
  function writesOf(body) {
    if (body.writes != null && typeof body.writes !== 'boolean') throw new Refused(400, 'writes: true when it has to be able to write');
    return body.writes === true;
  }

  /** The effort a start asks for; refused, as its model is, when its provider hasn't it. */
  async function effortFor(body, provider, model) {
    const effort = body.effort == null ? null : str(body.effort, 'effort', 32);
    try { await checkChoices(provider, { model, effort }); } catch (err) { throw new Refused(400, err.message); }
    return effort;
  }

  /** `unnamed`: on no set-up account, for a provider that has none (fallback.js). */
  async function launch(body, once = null, unnamed = false) {
    if (paused()) throw new Refused(409, 'the owner paused the director from Slack');
    if (!bridge?.directorReady()) throw new Refused(409, 'Slack is not set up here, and nothing the director does may go unseen');
    const cwd = str(body.cwd, 'cwd', 1024);
    const name = body.name == null ? null : str(body.name, 'name', 40);
    if (name && !/^[A-Za-z0-9_-]+$/.test(name)) throw new Refused(400, 'name: letters, digits, _ and - only');
    const model = body.model == null ? null : str(body.model, 'model', 64);
    if (model && !/^[A-Za-z0-9._[\]-]+$/.test(model)) throw new Refused(400, 'model: a model name, such as opus or claude-opus-5-5');
    const prompt = body.prompt == null ? null : str(body.prompt, 'prompt', BODY_MAX);
    const provider = await providerFor(body);
    const { env = null, profile = null } = unnamed ? {} : accountFor(body.account ?? null, provider) ?? {};
    const effort = await effortFor(body, provider, model);
    let r;
    try { r = await hands.act({ op: 'launch', provider: provider.id, dir: cwd, name, model, effort, env, writes: writesOf(body), ...(once ? { tag: once.tag, socket: once.socket } : {}) }); } catch (err) { throw new Refused(err.status ?? 400, err.message); }
    opened(once, r, profile);
    const l = { ref: once?.ref, provider: r.provider, pane: r.pane, socket: r.socket, tmux: r.tmux, cwd: r.dir, prompt: prompt?.trim() ? prompt : null, at: Date.now(), checking: true, profile };
    let s = await new Promise((resolve) => {
      l.found = resolve;
      launches.set(r.pane, l);
      setTimeout(() => resolve(null), LAUNCH_WAIT_MS).unref?.();
    });
    if (!s) {
      // Stopped on a question before it starts - a folder to trust, a first run - or ended: said, and the pane closed, rather than left waiting unseen.
      const x = await examine(l).catch(() => ({ state: 'starting' }));
      s = l.came ?? null;   // up while it was looked at
      if (!s && launches.get(r.pane) === l && x.state !== 'starting') {
        await abandon(l, x);
        throw new Refused(409, x.why);
      }
      l.checking = false;   // followed from here on: launch_failed if it never comes up
    }
    return { id: s?.sessionId ?? null, tmux: r.tmux, cwd: r.dir, writes: r.writes, ...(s ? {} : { pending: 'not up yet: its id comes with the started event, or launch_failed says why not' }) };
  }

  /* --- the owner, from Overlook ------------------------------------------------- */

  // Panes the owner started from Overlook, until the agent is up in them: their first dialog is the owner's to answer.
  const ownerLaunches = new Map();   // pane -> { pane, socket, tmux, cwd, at }
  const OWNER_LAUNCH_KEEP_MS = 15 * 60_000;

  /**
   * Started as `new <folder>` starts one from Slack: the owner's own profile,
   * the owner's session, its first message typed once it is up. It may
   * ask something before it starts - to trust a new folder, say: that is
   * answered, not given up on, as `asks`.
   */
  const ownerLaunch = (body) => startOnce('owner', body.ref, body, ownerStart);
  async function ownerStart(body, once) {
    const cwd = str(body.cwd, 'cwd', 1024);
    const name = body.name == null ? null : str(body.name, 'name', 40);
    if (name && !/^[A-Za-z0-9_-]+$/.test(name)) throw new Refused(400, 'name: letters, digits, _ and - only');
    const model = body.model == null ? null : str(body.model, 'model', 64);
    if (model && !/^[A-Za-z0-9._[\]-]+$/.test(model)) throw new Refused(400, 'model: a model name, such as opus or claude-opus-5-5');
    const prompt = body.prompt == null ? null : str(body.prompt, 'prompt', BODY_MAX);
    const named = await providerFor(body), provider = named.id;
    const effort = await effortFor(body, named, model);
    let r;
    try { r = await hands.act({ op: 'launch', provider, dir: cwd, name, model, effort, prompt: prompt?.trim() ? prompt : null, skipPermissions: !!body.skipPermissions, writes: writesOf(body), asks: true, ...(once ? { tag: once.tag, socket: once.socket } : {}) }); } catch (err) { throw new Refused(err.status ?? 400, err.message); }
    opened(once, r);
    const l = { provider, pane: r.pane, socket: r.socket, tmux: r.tmux, cwd: r.dir, at: Date.now() };
    ownerLaunches.set(r.pane, l);
    for (const [p, x] of ownerLaunches) if (Date.now() - x.at > OWNER_LAUNCH_KEEP_MS) ownerLaunches.delete(p);
    const up = (all) => (all ?? []).find((s) => s.pane === r.pane && s.sessionId && onServer(s, r));
    const end = Date.now() + LAUNCH_WAIT_MS;
    while (Date.now() < end) {
      hands.wake();
      const s = up(hands.sessions());
      if (s) { ownerLaunches.delete(r.pane); return { id: s.sessionId, tmux: r.tmux, cwd: r.dir, pane: r.pane, writes: r.writes }; }
      // Its shell shows first, for a moment, before the agent: only looked at once that has had time to draw.
      const since = Date.now() - l.at;
      const x = since > 2500 ? await early(l).catch(() => null) : null;
      if (x?.state === 'ended' && since > 10_000) { await settled(l, x); throw new Refused(409, x.why); }
      if (x?.state === 'asking') return { id: null, tmux: r.tmux, cwd: r.dir, pane: r.pane, writes: r.writes, asks: { text: x.text, choices: x.choices } };
      await new Promise((res) => setTimeout(res, 500));
    }
    return { id: null, tmux: r.tmux, cwd: r.dir, pane: r.pane, writes: r.writes, pending: 'not up yet: GET /launches/<pane> says how it is getting on' };
  }

  /** A pane the owner started, before the agent is up: up (with its id), starting, asking (what, and the choices), or ended. */
  async function early(l) {
    const s = (hands.sessions() ?? []).find((x) => x.pane === l.pane && x.sessionId && onServer(x, l));
    if (s) return { state: 'up', id: s.sessionId };
    let r;
    try { r = await hands.act({ op: 'early', provider: l.provider, pane: l.pane, socket: l.socket, any: true }); } catch (err) {
      return /gone/.test(err.message) ? { state: 'ended', why: `its tmux session closed before ${whoIs(l.provider)} started` } : { state: 'starting' };
    }
    const text = r.screen.text.split('\n').slice(-24).join('\n').trim();
    if (r.shell) return { state: 'ended', why: `${whoIs(l.provider)} ended before it started: ${clip(text.split('\n').filter(Boolean).slice(-4).join(' / '), 400)}`, text };
    if (r.screen.options?.length) return { state: 'asking', text, choices: r.screen.options.map((o, i) => ({ key: String(i + 1), label: o.label })) };
    return { state: 'starting', text };
  }

  /**
   * An owner's start that has come up or ended is forgotten; one that ended before the agent began
   * has its tmux session closed, as the director's are, so no shell is left behind that no
   * dashboard shows. Only a pane back at a shell that no one has open is closed.
   */
  async function settled(l, x) {
    if (x.state === 'up' || x.state === 'ended') ownerLaunches.delete(l.pane);
    if (x.state === 'ended') await hands.act({ op: 'close', pane: l.pane, socket: l.socket }).catch((err) => log(`owner start ${l.tmux}: ${err.message}`));
    return x;
  }

  function launchOf(pane) {
    const l = ownerLaunches.get(pane);
    if (!l) throw new Refused(404, 'not a start of the owner\'s that is still coming up');
    return l;
  }

  /** The owner answers a first dialog by its number. */
  async function earlyChoice(l, n) {
    const r = await hands.act({ op: 'early', provider: l.provider, pane: l.pane, socket: l.socket });
    const o = r.screen.options?.[n - 1];
    if (!o) throw new Refused(409, r.screen.options?.length ? `it offers ${r.screen.options.length} choices` : 'it is not asking anything now');
    await hands.act({ op: 'early', provider: l.provider, pane: l.pane, socket: l.socket, keys: o.keys.map((k) => k.toLowerCase()) });
    await new Promise((res) => setTimeout(res, 600));
    return settled(l, await early(l));
  }

  /** What the owner types, presses or runs: through the bridge, so the thread shows it, or straight in when Slack is not set up. */
  async function ownerType(id, text, what = 'typed') {
    if (bridge?.directorReady()) return bridge.directorType(id, text, what, 'owner');
    const r = await hands.act({ op: 'type', sessionId: id, text });
    if (r.waiting) throw new Refused(409, `it is asking something (${r.waiting}): answer that first`);
    return { sent: r.sent !== false, ...(r.cleared ? { cleared: r.cleared } : {}) };
  }

  async function ownerKeys(id, { keys = null, choice = null }) {
    if (bridge?.directorReady()) return bridge.directorKeys(id, { keys, choice }, 'owner');
    let pressed = keys;
    if (choice) {
      const opts = (await hands.act({ op: 'screen', sessionId: id })).screen?.options ?? [];
      const o = opts[choice - 1];
      if (!o) throw new Refused(409, opts.length ? `its prompt has ${opts.length} choices` : 'it is not asking anything now');
      pressed = o.keys.map((k) => k.toLowerCase());
    }
    const r = await hands.act({ op: 'keys', sessionId: id, keys: pressed });
    return { screen: r?.screen?.text ?? '' };
  }

  /* --- what is done to a session, by either key, and for a synced machine --------- */

  const str = (v, what, max) => {
    if (typeof v !== 'string' || !v.trim()) throw new Refused(400, `${what}: a string is needed`);
    if (v.length > max) throw new Refused(400, `${what}: too long`);
    return v;
  };
  const choiceOf = (v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 9) throw new Refused(400, 'choice: 1 to 9');
    return n;
  };
  const whole = (v, min, max, dflt) => Math.min(max, Math.max(min, Math.trunc(Number(v ?? dflt)) || dflt));
  /** Where a reader of what the owner typed left off: each transcript's offset, and how far back a first look goes. */
  function promptsAsk(b) {
    const c = b.cursor ?? {};
    if (typeof c !== 'object' || Array.isArray(c)) throw new Refused(400, 'cursor: { "<transcript>": { "offset": n } }, as the last answer gave it');
    const cursor = {};
    for (const [k, v] of Object.entries(c)) if (Number.isSafeInteger(v?.offset) && v.offset >= 0) cursor[k] = { offset: v.offset };
    const since = b.since == null ? 0 : Number(b.since);
    if (!Number.isFinite(since) || since < 0) throw new Refused(400, 'since: ms since the epoch');
    return { cursor, since };
  }

  const choicesOf = (screen) => (screen?.options ?? []).map((o, i) => ({ key: String(i + 1), label: o.label }));

  /** Keys to press: a choice on the prompt open now, by number, or keys by name. Never Ctrl-C. */
  function keysOf(b) {
    if (b.choice != null) return { choice: choiceOf(b.choice) };
    if (!Array.isArray(b.keys) || !b.keys.length || b.keys.length > 20 || b.keys.some((k) => typeof k !== 'string')) throw new Refused(400, 'keys: a list of key names, such as ["2"] or ["down", "enter"]');
    try { parseKeys(b.keys); } catch (err) { throw new Refused(400, err.message); }
    return { keys: b.keys };
  }

  /** A slash command, checked: what is typed for it is its provider's. */
  function commandOf(b) {
    const name = String(b.name ?? '');
    if (!COMMANDS.includes(name)) throw new Refused(400, 'name: compact, clear or model');
    const arg = b.arg == null ? '' : String(b.arg).trim();
    if (name === 'model' && !/^[A-Za-z0-9._[\]-]{1,64}$/.test(arg)) throw new Refused(400, 'model needs arg: a model name, such as opus');
    if (name !== 'model' && name !== 'compact' && arg) throw new Refused(400, `${name} takes no arg`);
    if (arg.length > 2000) throw new Refused(400, 'arg: too long');
    return { name, arg };
  }

  /** What to type into a session for one of its provider's commands; refused when it has none such. */
  function typedFor(provider, { name, arg }) {
    const text = driverOf(provider)?.command(name, arg);
    if (!text) throw new Refused(409, `${whoIs(provider)} has no ${name}`);
    return text;
  }

  /**
   * What the owner types at a session's keyboard, in order: text as it is,
   * printable characters only (Enter, Tab and the like are keys), and keys by
   * name. Never Ctrl-C.
   */
  function inputSeq(seq) {
    if (!Array.isArray(seq) || !seq.length) throw new Refused(400, 'seq: a list of { text } and { keys }');
    if (seq.length > INPUT_ITEMS) throw new Refused(400, `seq: at most ${INPUT_ITEMS} items`);
    let chars = 0;
    const out = seq.map((item, i) => {
      const fields = item && typeof item === 'object' && !Array.isArray(item) ? Object.keys(item) : [];
      if (fields.length === 1 && fields[0] === 'text') {
        if (typeof item.text !== 'string' || !item.text) throw new Refused(400, `seq[${i}].text: some text`);
        if (/[\p{Cc}\u2028\u2029]/u.test(item.text)) throw new Refused(400, `seq[${i}].text: printable characters only - Enter, Tab and Backspace are keys`);
        chars += item.text.length;
        return { text: item.text };
      }
      if (fields.length === 1 && fields[0] === 'keys') {
        if (!Array.isArray(item.keys) || !item.keys.length || item.keys.some((k) => typeof k !== 'string')) throw new Refused(400, `seq[${i}].keys: a list of key names`);
        try { parseKeys(item.keys); } catch (err) { throw new Refused(400, `seq[${i}].keys: ${err.message}`); }
        chars += item.keys.join('').length;
        return { keys: [...item.keys] };
      }
      throw new Refused(400, `seq[${i}]: { text } or { keys }`);
    });
    if (chars > INPUT_CHARS) throw new Refused(400, `seq: at most ${INPUT_CHARS} characters in all`);
    return out;
  }

  /**
   * What a session's screen shows. One in tmux: the terminal, as it is. One
   * outside it has no terminal to read, so its last turns stand in, as the
   * terminal would have shown them - `from: 'transcript'`, and nothing to press.
   */
  async function screenOf(s, ansi) {
    if (!s.pane) return asScreen(await latestTurns(s, SCREEN_TURNS), ansi);
    const r = await hands.act({ op: 'screen', sessionId: s.sessionId, ...(ansi ? { ansi: true } : {}) });
    return { text: r.screen.text, ...(ansi ? { ansi: r.screen.ansi ?? null } : {}), choices: choicesOf(r.screen) };
  }

  async function turnsOf(s, after, limit) {
    const t = await turnIndex(s.sessionId);
    const turns = t ? await readTurns(t, after, limit) : [];
    // The newest turn is done once the session has stopped working on it.
    for (const turn of turns) turn.done = turn.n < t.starts.length || (s.status !== 'busy' && s.status !== 'waiting');
    return { turns, next: turns.at(-1)?.n ?? after };
  }

  /** Its last `n` turns. */
  async function latestTurns(s, n) {
    const t = await turnIndex(s.sessionId);
    return t ? (await turnsOf(s, Math.max(0, t.starts.length - n), n)).turns : [];
  }

  /** Typed at its keyboard: nothing posted, nothing held for a prompt, nothing waited for. */
  async function inputTo(s, seq) {
    if (!s.controllable) throw new Refused(409, `can't type into it: ${s.why ?? 'it is not in a terminal'}`);
    await hands.act({ op: 'input', sessionId: s.sessionId, seq });
    return { ok: true };
  }

  function stopAs(s, as) {
    const id = s.sessionId, exit = typedFor(s.provider, { name: 'exit' });
    return write(id, async () => {
      // Said before typing: it can have exited before this hears back.
      const v = seen.get(id);
      if (v) v.stopping = true;
      try { return await (as === 'owner' ? ownerType(id, exit, 'stopped it with') : bridge.directorType(id, exit, 'stopped it with')); } catch (err) {
        if (v) v.stopping = false;
        throw err;
      }
    }, as);
  }

  /* --- the owner's other machines ------------------------------------------------- */

  const elsewhere = new Map();   // session id -> { machine, at, tmux }: the synced machine it was last listed on, and its tmux session and provider there
  const tails = new Map();       // session id there, outside tmux -> how many of its turns come before the ones its screen shows
  const here = () => ({ ...hands.here(), here: true });
  const there = (p) => ({ id: p.id, name: p.name, here: false });

  /** Ask a synced machine's director, for the owner; its refusal keeps its status. */
  async function peerCall(p, op, ms = 30_000) {
    try { return await hands.remote(p.id, op, ms); } catch (err) {
      throw new Refused(Number.isInteger(err.status) ? err.status : 409, err.message);
    }
  }

  /** A synced machine's sessions as the owner sees them here: the owner's, with their thread when it is here, and where they run. */
  function fromPeer(p, list, full) {
    const now = Date.now();
    for (const [id, w] of elsewhere) if ((full && w.machine === p.id) || now - w.at > ELSEWHERE_KEEP_MS) elsewhere.delete(id);
    return (Array.isArray(list) ? list : []).filter((s) => typeof s?.id === 'string').map(({ provider, ...s }) => {
      elsewhere.set(s.id, { machine: p.id, at: now, tmux: s.tmux, provider });
      // Its pane is in that machine's tmux, not one here, whatever its tracker sends.
      return { ...s, owner: 'owner', thread: bridge?.threadOf(s.id, p.id) ?? null, socket: null, pane: null, machine: there(p), provider: providerIdOf(provider) };
    });
  }

  /**
   * The screen of a synced machine's session outside tmux, made here from its
   * last turns, which any tracker there that lists it answers for: read from
   * where its screen began last time, so only the newest turns are read again.
   */
  async function screenThere(p, id, ansi) {
    let after = tails.get(id) ?? 0;
    let last = [];
    for (let page = 0; page < 50; page++) {
      const r = await peerCall(p, { ask: 'turns', id, after, limit: 100 }, LIST_MS);
      last = [...last, ...r.turns].slice(-SCREEN_TURNS);
      if (r.turns.length < 100) break;
      after = r.next;
    }
    for (const k of tails.keys()) if (!elsewhere.has(k)) tails.delete(k);
    tails.set(id, Math.max(0, (last[0]?.n ?? 1) - 1));
    return asScreen(last, ansi);
  }

  /** Every synced machine with its sessions: null from one that can't be reached, is too old to say, or didn't answer in time. */
  function peerLists() {
    return Promise.all(hands.peers().map(async (p) => ({
      p, list: p.ready ? await peerCall(p, { ask: 'sessions' }, LIST_MS).then((l) => fromPeer(p, l, true), () => null) : null,
    })));
  }

  /**
   * This machine and every synced one: whether it is connected now, how many
   * sessions it runs (null when that can't be known), and whether its tracker
   * shares them - false only for one connected with a tracker too old to.
   */
  const machinesOf = (count, lists) => [
    { ...here(), online: true, sessions: count, shares: true },
    ...lists.map(({ p, list }) => ({ ...there(p), online: p.online, sessions: list ? list.length : null, shares: !p.online || p.ready })),
  ];

  /** The synced machine a start names, by name or id: null for this one. */
  function machineOf(v) {
    if (typeof v !== 'string' || !v.trim()) throw new Refused(400, 'machine: a synced machine\'s name or id');
    const w = v.trim();
    const me = hands.here();
    if (w === me.id || w.toLowerCase() === me.name.toLowerCase()) return null;
    const all = hands.peers();
    const p = all.find((x) => x.id === w) ?? all.find((x) => x.name.toLowerCase() === w.toLowerCase());
    if (!p) throw new Refused(400, `machine: none is called ${clip(w, 64)} - there is ${[me.name, ...all.map((x) => x.name)].join(', ')}`);
    return p;
  }

  /**
   * Where a session runs: here ({ s }), or - for the owner - on a synced
   * machine ({ p }), the one it was last listed on, or failing that wherever
   * it is found now. What is then done to it there is refused, naming that
   * machine, if it can't be reached.
   */
  async function locate(id, owner) {
    const s = (await list(owner)).find((x) => x.sessionId === id);
    if (s) return { s };
    if (!owner) throw new Refused(404, 'no such session running here');
    const all = hands.peers();
    const p = all.find((x) => x.id === elsewhere.get(id)?.machine);
    if (p) return { p };
    for (const q of all.filter((x) => x.ready)) {
      try { if (fromPeer(q, await peerCall(q, { ask: 'sessions', id }, LIST_MS), false).length) return { p: q }; } catch { /* not there, or not now */ }
    }
    throw new Refused(404, 'no such session running here, or on a synced machine that answers');
  }

  /** What the owner types or runs in a session: here, through the thread it has here, or by the director on its machine. */
  function ownerTypeAt(at, id, text, how = 'typed') {
    if (!at.p) return ownerType(id, text, how);
    if (viaThread(at, id)) return bridge.directorType(id, text, how, 'owner', at.p.id);
    return peerCall(at.p, { ask: 'type', id, text, how });
  }

  function ownerKeysAt(at, id, k) {
    if (!at.p) return ownerKeys(id, k);
    if (viaThread(at, id)) return bridge.directorKeys(id, k, 'owner', at.p.id);
    return peerCall(at.p, { ask: 'keys', id, ...k });
  }

  /** A synced machine's session reached through its thread here: only one in tmux, as on its own machine. */
  function viaThread(at, id) {
    if (!bridge?.carries(id, at.p.id)) return false;
    if (!bridge.inTmux(id, at.p.id)) drivable({});
    return true;
  }

  /**
   * A synced machine asking, for the owner at the console there: answered as
   * the owner's key is answered here, for this machine's sessions only - it
   * never asks on, to a machine of its own.
   */
  async function forPeer(op, peer) {
    wantedAt = Date.now();
    const on = `on ${hands.here().name}`;
    const id = typeof op.id === 'string' ? op.id : '';
    switch (op.ask) {
      case 'sessions': return Promise.all((await list(true)).filter((x) => !op.id || x.sessionId === op.id).map((x) => describe(x)));
      case 'screen': return screenOf(drivable(await find(id, on)), !!op.ansi);
      case 'turns': return turnsOf(await find(id, on), whole(op.after, 0, Number.MAX_SAFE_INTEGER, 0), whole(op.limit, 1, 100, 20));
      case 'input': return inputTo(drivable(await find(id, on)), inputSeq(op.seq));
      case 'type': drivable(await find(id, on)); return ownerType(id, str(op.text, 'text', BODY_MAX), ['ran', 'stopped it with'].includes(op.how) ? op.how : 'typed');
      case 'keys': drivable(await find(id, on)); return ownerKeys(id, keysOf(op));
      case 'stop': return stopAs(drivable(await find(id, on)), 'owner');
      case 'prompts': return ownerLines(promptsAsk(op));
      case 'board': return boardFor(op, peer.id);
      // Its own sessions looked at first: a start goes on the tmux server they use.
      case 'launch': await list(); return { ...(await ownerLaunch(op.body ?? {})), machine: here() };
      case 'launch-state': { const l = launchOf(String(op.pane)); return { ...(await settled(l, await early(l))), machine: here() }; }
      case 'launch-keys': return { ...(await earlyChoice(launchOf(String(op.pane)), choiceOf(op.choice))), machine: here() };
      default: throw new Refused(400, `${clip(op.ask, 40)}: not something this tracker answers`);
    }
  }

  /* --- the API ------------------------------------------------------------------ */

  /**
   * The sessions here. The owner sees every one with a terminal: one outside
   * tmux is followed - its state, what it said, its turns - though nothing
   * reaches its keyboard. The director sees only those in tmux, which it can drive.
   */
  async function list(owner = false) {
    hands.wake();
    let all = hands.sessions();
    for (let i = 0; !all && i < 30; i++) { await new Promise((r) => setTimeout(r, 100)); all = hands.sessions(); }
    return (all ?? []).filter((s) => owner || s.pane);
  }

  /** For the owner on a synced machine. */
  async function find(id, where = 'here') {
    const s = (await list(true)).find((x) => x.sessionId === id);
    if (!s) throw new Refused(404, `no such session running ${where}`);
    return s;
  }

  /** A session outside tmux has no screen to show and no keyboard to reach. */
  function drivable(s) {
    if (!s.pane) throw new Refused(409, 'it runs outside tmux, so it can only be followed from here: start it in tmux to see its screen and answer it');
    return s;
  }

  /**
   * A session as the API shows it. The owner's key also gets where its pane is -
   * the tmux server's socket (null for the default one) and the pane's id - for
   * a terminal of its own; null for one outside tmux.
   */
  async function describe(s, owner = false) {
    const i = hands.info(s.sessionId) ?? {};
    const state = s.status === 'busy' ? 'working' : s.status === 'waiting' ? 'waiting' : 'idle';
    return {
      id: s.sessionId, name: s.tmux ?? s.name ?? (path.basename(s.cwd ?? '') || null), title: s.title ?? null,
      tmux: s.tmux ?? null, cwd: s.cwd ?? null, home: s.home ?? null, state,
      waiting: state === 'waiting' ? await prompt(s, 1) : null,
      context: i.context?.tokens ? { tokens: i.context.tokens, percent: percentOf(i.context) } : null,
      account: i.account ?? null, startedAt: s.startedAt ?? null,
      lastActivityAt: Math.max(s.statusAt ?? 0, i.lastActivityAt ?? 0) || null,
      owner: owns(s.sessionId) ? 'director' : 'owner',
      thread: bridge?.threadOf(s.sessionId) ?? null,
      controllable: !!s.controllable,
      ...(owner ? { socket: s.socket ?? null, pane: s.pane ?? null } : {}),
      machine: here(), provider: s.provider,
    };
  }

  async function body(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > BODY_MAX + 4096) throw new Refused(400, 'too large');
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    try { return text ? JSON.parse(text) : {}; } catch { throw new Refused(400, 'not JSON'); }
  }

  /** Only from this machine, never from a browser, and only with a key: which one says who is acting. */
  function allowed(req, url) {
    const ip = req.socket.remoteAddress ?? '';
    if (!/^(?:127\.|::1$|::ffff:127\.)/.test(ip)) throw new Refused(403, 'loopback only');
    if (req.headers.origin !== undefined) throw new Refused(403, 'not from a web page');
    const m = String(req.headers.authorization ?? '').match(/^Bearer\s+(\S+)$/i);
    const given = Buffer.from(m?.[1] ?? '');
    const is = (k) => { const key = Buffer.from(k); return given.length === key.length && crypto.timingSafeEqual(given, key); };
    if (is(directorKey())) { wantedAt = Date.now(); return 'director'; }
    if (is(ownerKey())) { wantedAt = Date.now(); return 'owner'; }
    if (url.pathname.startsWith('/api/director/board/') && is(boardKey())) return 'session';
    throw new Refused(401, 'a key is needed: Authorization: Bearer <~/.claude/tracker/director.key>');
  }

  async function route(req, res, url, as = allowed(req, url)) {
    const owner = as === 'owner';
    const parts = url.pathname.replace(/^\/api\/director\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
    const [a, id, op] = parts;
    const get = req.method === 'GET', postReq = req.method === 'POST';
    if (a === 'machines' && !id && get) {
      if (!owner) throw new Refused(403, 'only the owner\'s key lists the machines');
      const [mine, lists] = await Promise.all([list(true), peerLists()]);
      return { machines: machinesOf(mine.length, lists) };
    }
    if ((a === 'priority' || a === 'run-next' || a === 'lending') && !id && postReq) {
      // The owner's own, as on the dashboard: never the director's, whose sessions would go first.
      if (!owner) throw new Refused(403, 'only the owner sets the priorities, what runs next and what a machine lends');
      const b = await body(req);
      const p = b.machine == null ? null : machineOf(b.machine);
      let job;
      if (a === 'priority') {
        try { checkPriority(b.project, b.tier); } catch (err) { throw new Refused(400, err.message); }
        job = { k: 'prio', project: b.project, tier: b.tier };
      } else if (a === 'lending') {
        job = { k: 'lend', set: b };
      } else {
        const pid = Number(b.pid);
        if (!Number.isInteger(pid) || pid <= 0) throw new Refused(400, 'pid: a waiting job\'s, as the machine panel lists it');
        job = { k: 'next', pid };
      }
      if (p && !p.online) throw new Refused(409, `${p.name} is not connected`);
      try { return await hands.box(p?.id ?? null, job, 'you, in Overlook'); } catch (err) { throw new Refused(err.status ?? 409, err.message); }
    }
    if (a === 'board' && !op) {
      if (get && id === 'settings' && as !== 'session') return boardState();
      if (get && !id) return entriesSince(url.searchParams.get('after'), whole(url.searchParams.get('limit'), 1, 500, 200));
      if (postReq && id) {
        const b = await body(req);
        if (id === 'settings' && owner) boardKey();   // there for its sessions from when one is on
        const who = as === 'session' ? sessionActor(String(req.headers['x-session'] ?? '')) : { kind: as };
        const r = await board(id, who, b, { owns, remote: (m, ask) => {
          const p = hands.peers().find((x) => x.id === m);
          return p ? peerCall(p, ask) : Promise.reject(new Refused(409, 'the machine that task was made on is not connected'));
        } });
        if (id === 'read' && r.read.length) emit(who.session, 'board_read', { entries: r.read });
        return r;
      }
    }
    if (a === 'fallback' && !op) {
      if (get && !id) return { ...fallback.state(), machine: here() };
      if (postReq) {
        if (!owner) throw new Refused(403, 'only the owner says whether work goes on with another provider');
        const b = await body(req);
        return id ? { move: await fallback.answer(id, b.move) } : { settings: await setFallback(b) };
      }
    }
    if (a === 'outcomes' && !id && get) {
      if (!owner) throw new Refused(403, 'only the owner\'s key reads the outcome log');
      return { machine: here().id, ...outcomesSince(url.searchParams.get('after'), whole(url.searchParams.get('limit'), 1, 500, 200)) };
    }
    if (a === 'prompts' && !id && postReq) {
      if (!owner) throw new Refused(403, 'what the owner typed is read with the owner\'s key');
      const b = await body(req);
      const p = b.machine == null ? null : machineOf(b.machine);
      const ask = promptsAsk(b);
      return p ? { ...(await peerCall(p, { ask: 'prompts', ...ask }, PROMPTS_MS)), machine: there(p) } : { ...ownerLines(ask), machine: here() };
    }
    if (a === 'providers' && !id && get) return { providers: await startable(), machine: here() };
    if (a === 'sessions' && !id && get) {
      const [sessions, lists] = await Promise.all([list(owner).then((l) => Promise.all(l.map((x) => describe(x, owner)))), owner ? peerLists() : null]);
      if (!owner) return { paused: paused(), sessions };
      return { paused: paused(), sessions: [...sessions, ...lists.flatMap((x) => x.list ?? [])], machines: machinesOf(sessions.length, lists) };
    }
    if (a === 'sessions' && !id && postReq) {
      const b = await body(req);
      const p = b.machine == null ? null : machineOf(b.machine);
      if (!owner) {
        if (p) throw new Refused(403, 'the director works only on this machine\'s sessions');
        return startOnce('director', b.ref, b, launch);
      }
      if (!p) return { ...(await ownerLaunch(b)), machine: here() };
      if (b.ref != null && p.online && !p.starts) throw new Refused(409, `${p.name}'s tracker is too old to keep a ref, and could start it twice: update it there`);
      const { machine: _, ...rest } = b;
      const r = await peerCall(p, { ask: 'launch', body: rest }, LAUNCH_WAIT_MS + 30_000);
      // A pane is one tmux server's: named with its machine, so no two machines' starts share a name.
      return { ...r, pane: `${p.id}/${r.pane}`, machine: there(p) };
    }
    if (a === 'launches') {
      if (!owner) throw new Refused(403, 'the owner\'s starts are the owner\'s');
      const m = String(id ?? '').match(/^([0-9a-f]{6,32})\/(%\d+)$/);
      const p = m && hands.peers().find((x) => x.id === m[1]);
      if (m && !p) throw new Refused(404, 'not a start of the owner\'s that is still coming up');
      if (get && !op) {
        if (p) return { ...(await peerCall(p, { ask: 'launch-state', pane: m[2] })), machine: there(p) };
        const l = launchOf(id);
        return { ...(await settled(l, await early(l))), machine: here() };
      }
      if (postReq && op === 'keys') {
        const n = choiceOf((await body(req)).choice);
        if (p) return { ...(await peerCall(p, { ask: 'launch-keys', pane: m[2], choice: n })), machine: there(p) };
        return { ...(await earlyChoice(launchOf(id), n)), machine: here() };
      }
      throw new Refused(404, 'not found');
    }
    if (a === 'sessions' && id && !op && get) {
      const at = await locate(id, owner);
      if (at.s) return describe(at.s, owner);
      const [d] = fromPeer(at.p, await peerCall(at.p, { ask: 'sessions', id }, LIST_MS), false);
      if (!d) { elsewhere.delete(id); throw new Refused(404, `no such session running on ${at.p.name}`); }
      return d;
    }
    if (a === 'sessions' && id && op && parts.length === 3) {
      if (op === 'input' && !owner) throw new Refused(403, 'only the owner types at its keyboard');
      if (op === 'hand' && !owner) throw new Refused(403, 'only the owner hands a session over');
      const at = await locate(id, owner);
      const s = at.s;
      // Read here, its turns and screen come from its transcript when it has no tmux pane; anything else needs one.
      if (s && op !== 'turns' && op !== 'screen') drivable(s);
      if (get && op === 'screen') {
        const ansi = ['1', 'true'].includes(url.searchParams.get('ansi') ?? '');
        if (s) return screenOf(s, ansi);
        // Listed there with no tmux session (null, not missing, which a tracker from before says).
        return elsewhere.get(id)?.tmux === null ? screenThere(at.p, id, ansi) : peerCall(at.p, { ask: 'screen', id, ansi });
      }
      if (get && op === 'turns') {
        const after = whole(url.searchParams.get('after'), 0, Number.MAX_SAFE_INTEGER, 0);
        const limit = whole(url.searchParams.get('limit'), 1, 100, 20);
        return s ? turnsOf(s, after, limit) : peerCall(at.p, { ask: 'turns', id, after, limit });
      }
      if (postReq && op === 'input') {
        const seq = inputSeq((await body(req)).seq);
        return s ? inputTo(s, seq) : peerCall(at.p, { ask: 'input', id, seq });
      }
      if (postReq && op === 'type') {
        const text = str((await body(req)).text, 'text', BODY_MAX);
        return owner ? ownerTypeAt(at, id, text) : write(id, () => bridge.directorType(id, text));
      }
      if (postReq && op === 'hand') {
        if (at.p) throw new Refused(409, 'the director works only on this machine\'s sessions');
        const to = String((await body(req)).to ?? '');
        if (to !== 'director' && to !== 'owner') throw new Refused(400, 'to: director or owner');
        const changed = this_.hand(id, to === 'director');
        if (changed && bridge?.directorReady()) {
          bridge.directorNote(id, to === 'director' ? ':computer: *you, in Overlook* handed this session to the director' : ':computer: *you, in Overlook* took this session back from the director').catch(() => {});
        }
        return { owner: owns(id) ? 'director' : 'owner', changed };
      }
      if (postReq && op === 'keys') {
        const k = keysOf(await body(req));
        return owner ? ownerKeysAt(at, id, k) : write(id, () => bridge.directorKeys(id, k));
      }
      if (postReq && op === 'command') {
        const typed = typedFor(s ? s.provider : elsewhere.get(id)?.provider, commandOf(await body(req)));
        return owner ? ownerTypeAt(at, id, typed, 'ran') : write(id, () => bridge.directorType(id, typed, 'ran'));
      }
      if (postReq && op === 'stop') {
        if (s) return stopAs(s, as);
        if (viaThread(at, id)) return bridge.directorType(id, typedFor(elsewhere.get(id)?.provider, { name: 'exit' }), 'stopped it with', 'owner', at.p.id);
        return peerCall(at.p, { ask: 'stop', id });
      }
    }
    if (owner && (a === 'events' || a === 'thread')) throw new Refused(403, 'the director\'s own');
    if (a === 'events' && !id && get) {
      const after = Math.max(0, Number(url.searchParams.get('after') ?? 0) || 0);
      const wait = Math.min(25, Math.max(0, Number(url.searchParams.get('wait') ?? 0) || 0));
      return events(after, wait, res);
    }
    if (a === 'thread' && postReq) {
      if (!bridge?.directorReady()) throw new Refused(409, 'Slack is not set up here');
      const b = await body(req);
      const text = str(b.text, 'text', 12_000);
      const choices = b.choices == null ? null : b.choices;
      if (choices && (!Array.isArray(choices) || choices.length > 9 || choices.some((c) => typeof c?.key !== 'string' || !c.key || typeof c?.label !== 'string' || !c.label))) {
        throw new Refused(400, 'choices: at most 9 of { key, label }');
      }
      if (!id) {
        const kind = String(b.kind ?? 'note');
        if (!['brief', 'decision', 'note'].includes(kind)) throw new Refused(400, 'kind: brief, decision or note');
        return bridge.directorPost({ text, kind, ref: b.ref == null ? null : String(b.ref).slice(0, 200), choices });
      }
      const r = await bridge.directorEdit(id, { text, choices });
      if (!r) throw new Refused(404, 'not a message of the director\'s');
      return r;
    }
    throw new Refused(404, 'not found');
  }

  /**
   * For Overlook, where this machine is linked to it (link.js): what the owner's
   * key gets, by the same way in and with the same refusals, for this machine's
   * own sessions.
   */
  const linked = {
    /** Those running here; null before the first look at them, which is not none. */
    async sessions() {
      wantedAt = Date.now();
      const all = await list(true);
      return hands.sessions() && Promise.all(all.map((s) => describe(s)));
    },
    turns: async (id, n) => latestTurns(await find(id), n),
    ask(method, parts, { body: sent, query = {} } = {}) {
      wantedAt = Date.now();
      const req = Object.assign(Readable.from(sent ? [Buffer.from(JSON.stringify(sent))] : []), { method, headers: {} });
      return route(req, null, { pathname: `/api/director/${parts.map(encodeURIComponent).join('/')}`, searchParams: new URLSearchParams(query) }, 'owner');
    },
  };

  /** What going on with another provider needs of the sessions here (fallback.js). */
  const carry = {
    owns,
    transcript: (id) => hands.transcript(id)?.path ?? null,
    told: (kind, detail) => emit(detail.from.session, kind, detail),
    /** Its first turn and its latest `n`, and how many there are; null before it has said anything. */
    async turns(id, n) {
      const t = await turnIndex(id);
      if (!t?.starts.length) return null;
      return { total: t.starts.length, first: (await readTurns(t, 0, 1))[0], last: await readTurns(t, Math.max(0, t.starts.length - n), n) };
    },
    /** Why one started for this session's owner could not be; null when it could. */
    cannot(id, provider) {
      if (!owns(id)) return null;
      if (paused()) return 'the owner paused the director';
      if (!bridge?.directorReady()) return 'Slack is not set up here, and nothing the director does may go unseen';
      return provider.session.account && Object.keys(accountsOf()).length ? `the director's sessions run on accounts of their own, and nothing says which of ${provider.session.who}'s this is for` : null;
    },
    async stop(s) {
      const v = seen.get(s.sessionId);
      if (v) v.stopping = true;
      try { await hands.act({ op: 'end', sessionId: s.sessionId, text: typedFor(s.provider, { name: 'exit' }) }); } catch (err) { this.unstop(s); throw err; }
    },
    /** A move's first session, gone while the tracker was down: its end is told now, if it never was. */
    left(id, moving) { if (!leaving.has(moving) && !q.movingTold.get(id, moving)) emit(id, 'exited', { moving }); },
    unstop(s) { const v = seen.get(s.sessionId); if (v) v.stopping = false; },
    /** `on`: the tmux server to put it on. */
    start: (as, ref, b, on) => startOnce(as, ref, b, as === 'owner' ? ownerStart : (x, once) => launch(x, once, true), on),
    /** The start kept for a ref: { at, session, tmux, … }, or undefined. */
    started: (as, ref) => q.start.get(`${as}:${ref}`),
    /** How such a start is getting on, as GET /launches/<pane> says it; one that ended has its tmux session closed. */
    early: async (row) => settled(row, await early(row)),
  };

  const this_ = {
    /** Answer a request under /api/director/. */
    handle(req, res, url, sendJson) {
      route(req, res, url).then((r) => sendJson(res, r), (err) => {
        const said = Number.isInteger(err.status);
        if (!said) log(`director ${url.pathname}: ${err.message}`);
        if (!res.headersSent) sendJson(res, { error: err.message }, said ? err.status : 409);
      });
    },
    attach(b, f) { bridge = b; fallback = f; },
    carry,
    linked,
    firstTyped,
    /** A synced machine's request, over the sync link, for the owner at the console there. */
    console: forPeer,
    /** Worth following the sessions here for: it has asked lately, or has sessions of its own. */
    wanted: () => Date.now() - wantedAt < 10 * 60_000 || !!q.owned.all().length,
    sessions,
    items,
    owns,
    paused,
    /** The owner, from Slack: a session handed over or taken back, the director paused or resumed, a reply, a tap. */
    hand(id, on) {
      if (on === owns(id)) return false;
      if (on) q.give.run(id, Date.now(), 'handed'); else q.take.run(id);
      emit(id, on ? 'handed_over' : 'taken_back');
      return true;
    },
    pause(on) {
      if (on === paused()) return false;
      setMeta('director_paused', on ? '1' : '0');
      emit(null, on ? 'paused' : 'resumed');
      return true;
    },
    owner(kind, detail, from = null) { emit(null, kind, detail, from); },
    stop() { clearInterval(watch); clearInterval(pruner); for (const w of waiters) w(); },
  };
  return this_;
}
