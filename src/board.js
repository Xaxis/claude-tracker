import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, ensureDataDir } from './paths.js';
import { db, tx } from './db.js';
import { importEntry, machine, machineCalled, remoteMachines } from './replica.js';
import { lines, tidy } from './text.js';
import { projectOf } from './machine.js';
import { runningEntries } from './api.js';

/**
 * The board: what sessions tell each other about work. Tasks and who has each,
 * the commands run and what they printed, what was decided, and messages.
 *
 * It is a log of entries, each written once and never changed, so machines
 * that sync only ever copy them. What a task's state is comes from reading its
 * entries in order. Taking or ending one is settled on the machine the task
 * was made on, in one transaction, so two sessions can never both have it.
 *
 * It plans nothing and starts nothing: a planner's own task is named by `ref`.
 * Off for every project until the owner turns it on, and an entry is
 * information, never permission: who wrote it is always kept beside it.
 */

export class BoardError extends Error { constructor(status, message) { super(message); this.status = status; } }
const no = (status, message) => { throw new BoardError(status, message); };

/* --- what the owner has turned on -------------------------------------------- */

export const SETTINGS = path.join(DATA_DIR, 'board.json');

export function boardSettings() {
  try { return JSON.parse(fs.readFileSync(SETTINGS, 'utf8')).projects ?? {}; } catch { return {}; }
}
export const isOn = (project) => !!project && Object.hasOwn(boardSettings(), project);

/**
 * Turn a project's board on or off. `mayMessage` says which sessions may message
 * its own: pairs of [from, to], from as "project/session" and to as a session
 * of this project, with * for any part. Unsaid, its own sessions may.
 */
export function setBoard({ project, on, mayMessage: allow }) {
  if (typeof project !== 'string' || !/^[\w.@+-]{1,100}$/.test(project)) no(400, 'project: its name, as the dashboard shows it');
  if (typeof on !== 'boolean') no(400, 'on: true or false');
  if (allow != null && (!Array.isArray(allow) || allow.length > 50
    || allow.some((p) => !Array.isArray(p) || p.length !== 2 || p.some((x) => typeof x !== 'string' || !x || x.length > 200)))) no(400, 'mayMessage: pairs of [from, to]');
  const projects = boardSettings();
  if (on) projects[project] = { ...projects[project], ...(allow ? { mayMessage: allow } : {}) }; else delete projects[project];
  ensureDataDir();
  const tmp = `${SETTINGS}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ projects }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, SETTINGS);
  return boardState();
}

/** The projects whose board is on, each with who may message its sessions. */
export const boardState = () => ({ projects: Object.fromEntries(Object.entries(boardSettings()).map(([p, s]) => [p, { on: true, mayMessage: rulesOf(p, s) }])) });
const rulesOf = (project, s) => s?.mayMessage ?? [[`${project}/*`, '*']];

const like = (pattern, s) => new RegExp(`^${pattern.split('*').map((x) => x.replace(/[\\^$.|?+()[\]{}]/g, '\\$&')).join('.*')}$`, 'i').test(s);

/** Whether the owner lets this session message that one. The owner and the director always may. */
function mayMessage(from, to) {
  if (from.kind !== 'session') return true;
  return rulesOf(to.project, boardSettings()[to.project])
    .some(([f, t]) => like(f, `${from.project}/${from.name}`) && like(t, to.name));
}

/* --- who is here --------------------------------------------------------------- */

const nameOf = (s) => String(s.name || path.basename(s.cwd ?? '') || s.sessionId.slice(0, 8)).slice(0, 120);

/** Every session running on this machine and those synced: { session, name, project, machine }. */
function people() {
  const me = machine();
  const as = (s, m) => ({ session: s.sessionId, name: nameOf(s), project: projectOf(s.cwd), cwd: s.cwd ?? null, machine: m });
  return [...[...runningEntries()].map(({ s }) => as(s, me.id)), ...remoteMachines().flatMap((m) => m.running.map((s) => as(s, m.id)))];
}

/** The session acting: one running here, in a project whose board is on. */
export function sessionActor(id) {
  const s = people().find((x) => x.session === id && x.machine === machine().id);
  if (!s) no(403, 'the board is for sessions running on this machine: this one is not among them');
  if (!isOn(s.project)) no(409, `the board is off for ${s.project}: only the owner turns it on`);
  return { kind: 'session', ...s };
}

/** Whether a session is known to have ended: its machine is here or connected, and does not list it. */
function ended(session, where) {
  if (people().some((x) => x.session === session)) return false;
  return where === machine().id || remoteMachines().some((m) => m.id === where && m.online);
}

/* --- entries -------------------------------------------------------------------- */

/**
 * In a transaction of its own, in turn with the tracker's other writes: they
 * share a connection, and reading transcripts keeps a transaction open while
 * it waits for the disk.
 */
let inTurn = (fn) => fn();
export const boardInTurn = (serial) => { inTurn = serial; };
const inTx = async (fn) => inTurn(() => tx(fn));

const COLS = ['id', 'at', 'seq', 'project', 'task', 'kind', 'by_kind', 'session', 'name', 'machine', 'to_session', 'to_name', 'ref', 'doc', 'via'];

/** Text as it is kept: no terminal codes, and nothing that looks like a key. */
export function kept(text) {
  return lines(String(text ?? ''))
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[a private key]')
    .replace(/\b(?:sk-|sk_live_|sk_test_|rk_live_|gh[pousr]_|github_pat_|xox[abprs]-|xapp-|AKIA|AIza|re_)[\w-]{12,}|\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+/g, '[a key]')
    .replace(/(\b\w*(?:api_?key|token|secret|passw(?:or)?d|pwd)\w*["']?\s*[=:]\s*["']?)[^\s"',;]{6,}/gi, '$1[hidden]')
    .replace(/(\bBearer\s+)[\w.~+/-]{12,}=*/gi, '$1[hidden]')
    .replace(/(:\/\/[^\s:/@]*:)[^\s@/]+@/g, '$1[hidden]@');
}
/** The start and the end of something long: a failure is told at the end. */
const ends = (s, n) => (s.length > n ? `${s.slice(0, Math.floor(n / 5))}\n… ${s.length - n} characters left out …\n${s.slice(-Math.ceil(n * 4 / 5))}` : s);
const text = (v, what, max, need = true) => {
  if (v == null || v === '') return need ? no(400, `${what} is needed`) : null;
  if (typeof v !== 'string') no(400, `${what}: text`);
  if (v.length > max) no(400, `${what}: at most ${max} characters - put the rest in a file and name it`);
  return kept(v);
};
const texts = (v, what) => {
  if (v == null) return [];
  if (!Array.isArray(v) || v.length > 30) no(400, `${what}: a list of at most 30`);
  return v.map((x) => text(x, what, 1000));
};
const sha = (v) => (v == null || v === '' ? null : /^[0-9a-f]{7,64}$/i.test(v) ? v.toLowerCase() : no(400, 'commit: its id'));
function command(c, max) {
  if (!c || typeof c !== 'object') no(400, 'a command: { cmd, output, ok }');
  if (c.ok != null && typeof c.ok !== 'boolean') no(400, 'ok: true, false, or left out when not known');
  if (c.output != null && typeof c.output !== 'string') no(400, 'output: what it printed');
  return { cmd: text(c.cmd, 'cmd', 2000), ok: c.ok ?? null, output: ends(kept(c.output), max) };
}

/** One entry, stored inside the caller's transaction. */
function write(d, who, e) {
  const doc = JSON.stringify(e.doc ?? {});
  if (doc.length > 60_000) no(400, 'too long: put it in a file and name it');
  const row = {
    id: `${machine().id}:${crypto.randomBytes(9).toString('hex')}`, at: Date.now(), seq: e.seq ?? null, project: e.project, task: e.task ?? null, kind: e.kind,
    by_kind: who.kind, session: who.session ?? null, name: who.name ?? null, machine: who.machine ?? machine().id,
    to_session: e.to?.session ?? null, to_name: e.to?.name ?? null, ref: e.ref ?? null, doc, via: who.via ?? null,
  };
  if (e.kind === 'task') row.task = row.id;
  store(d, row);
  return row;
}
const store = (d, row) => d.prepare(`INSERT INTO board_entries (${COLS.join(', ')}) VALUES (${COLS.map(() => '?').join(', ')}) ON CONFLICT(id) DO NOTHING`)
  .run(...COLS.map((c) => row[c] ?? null));

/** An entry as it is shown. */
const shown = (r) => ({
  id: r.id, at: r.at, project: r.project, task: r.task, kind: r.kind,
  // `via`: another machine's tracker sent it, and is all there is to say who wrote it.
  by: { kind: r.by_kind, session: r.session, name: r.name, machine: r.machine, ...(r.via ? { via: { id: r.via, name: machineCalled(r.via) } } : {}) },
  ...(r.to_session || r.to_name ? { to: { session: r.to_session, name: r.to_name } } : {}), ...(r.ref ? { ref: r.ref } : {}), ...JSON.parse(r.doc),
});

/* --- tasks ------------------------------------------------------------------------ */

const homeOf = (task) => task.slice(0, task.indexOf(':'));

/** A task and its state, from the entries that change it in the order its own machine gave them. */
function fold(rows) {
  let t = null;
  for (const r of rows) {
    const doc = JSON.parse(r.doc);
    if (r.kind === 'task') t = { id: r.id, project: r.project, title: doc.title, detail: doc.detail, commit: doc.commit, ref: r.ref, planned: r.by_kind !== 'session' && !!r.ref, at: r.at, state: 'open', holder: null, seq: r.seq };
    if (!t) continue;
    if (r.kind === 'claim') Object.assign(t, { state: 'claimed', holder: { ...doc.holder, since: r.at } });
    if (r.kind === 'release' || r.kind === 'handoff') Object.assign(t, { state: 'open', holder: null });
    if (r.kind === 'done' || r.kind === 'dropped') Object.assign(t, { state: r.kind, holder: null });
    Object.assign(t, { seq: r.seq, changed: r.at });
  }
  return t;
}
function taskOf(id) {
  if (typeof id !== 'string' || id.length > 200) no(400, 'task: its id');
  const t = fold(db().prepare('SELECT * FROM board_entries WHERE task = ? AND seq IS NOT NULL ORDER BY seq').all(id));
  return t ?? no(404, 'no such task on the board here');
}
export function tasks(project, all = false) {
  const by = new Map();
  for (const r of db().prepare('SELECT * FROM board_entries WHERE seq IS NOT NULL AND (? IS NULL OR project = ?) ORDER BY seq').all(project, project)) {
    if (!by.has(r.task)) by.set(r.task, []);
    by.get(r.task).push(r);
  }
  return [...by.values()].map(fold).filter((t) => t && (all || t.state === 'open' || t.state === 'claimed')).sort((a, b) => a.at - b.at);
}

const holds = (who, t) => t.state === 'claimed' && (who.kind !== 'session' || t.holder.session === who.session);

/** What changes a task's state. Runs on the task's own machine, whoever asks; returns the entries made. */
function change(op, who, b) {
  return inTx((d) => {
    const t = taskOf(b.task);
    if (!isOn(t.project)) no(409, `the board is off for ${t.project}`);
    if (who.kind === 'session' && who.project !== t.project) no(403, `that task is ${t.project}'s`);
    const put = (kind, doc, more = {}) => write(d, who, { kind, project: t.project, task: t.id, seq: t.seq + 1, doc, ...more });
    if (t.state === 'done' || t.state === 'dropped') no(409, `it is ${t.state} already: add a new task for what is left`);
    if (op === 'claim') {
      const holder = b.holder;
      if (t.planned && who.kind === 'session') no(403, 'this task is the director\'s or the owner\'s to give out: it is claimed for the session they choose, not by asking');
      if (t.holder?.session === holder.session) return [];
      // A planner gives its own task to another even while the one that had it runs.
      if (t.planned && t.holder) return [put('claim', { holder, replaced: t.holder })];
      if (t.holder) {
        const gone = ended(t.holder.session, t.holder.machine);
        if (!gone) no(409, `${t.holder.name} has it, and is still running or cannot be asked`);
        if (b.takeover !== true) no(409, `${t.holder.name} had it and has ended: claim it with takeover to go on from there`);
      }
      return [put('claim', { holder, ...(t.holder ? { takeover: t.holder } : {}) })];
    }
    // A planner may end its own task with no one on it: given up after its last attempt let go, say.
    const own = t.planned && !t.holder && who.kind !== 'session' && op === 'finish' && b.outcome !== 'released';
    if (!own && !holds(who, t)) no(409, t.holder ? `${t.holder.name} has it, not you` : 'claim it first');
    if (op === 'handoff') return [put('handoff', b.doc)];
    return [put(b.outcome === 'released' ? 'release' : b.outcome, { note: b.note, commit: b.commit, holder: t.holder })];
  });
}

/* --- messages ------------------------------------------------------------------------ */

/** The one session a message is for: by id, by the start of one, or by name, in the sender's project first. */
function recipient(who, to) {
  const want = text(to, 'to', 200).toLowerCase();
  const all = people().filter((p) => isOn(p.project) && p.session !== who.session);
  const [proj, rest] = want.includes('/') ? [want.slice(0, want.indexOf('/')), want.slice(want.indexOf('/') + 1)] : [null, want];
  const named = (p) => p.name.toLowerCase() === want || (proj && p.project.toLowerCase() === proj && p.name.toLowerCase() === rest);
  let hit = all.filter((p) => p.session.toLowerCase() === want || (want.length >= 8 && p.session.toLowerCase().startsWith(want)));
  if (!hit.length) hit = all.filter(named);
  if (hit.length > 1 && hit.some((p) => p.project === who.project)) hit = hit.filter((p) => p.project === who.project);
  if (hit.length > 1) no(409, `${hit.length} sessions are called that: name one by its id - ${hit.map((p) => `${p.name} ${p.session.slice(0, 8)}`).join(', ')}`);
  const p = hit[0] ?? no(404, 'no such session running with its board on. A message to a task waits for whoever has it');
  if (!mayMessage(who, p)) no(403, `the owner has not let ${who.project} sessions message ${p.name}`);
  return p;
}

/**
 * What a session has not read: messages to it, to a session of its name that
 * has ended since (one restarted), and on a task it has.
 */
function unread(who) {
  const mine = new Set(tasks(who.project).filter((t) => t.holder?.session === who.session).map((t) => t.id));
  const running = new Set(people().map((p) => p.session));
  return db().prepare(`SELECT e.* FROM board_entries e WHERE e.kind = 'message' AND e.project = ? AND e.session IS NOT ?
      AND NOT EXISTS (SELECT 1 FROM board_reads r WHERE r.entry = e.id AND r.session = ?) ORDER BY e.at, e.n`).all(who.project, who.session, who.session)
    .filter((r) => (r.to_session ? r.to_session === who.session || (r.to_name === who.name && !running.has(r.to_session)) : mine.has(r.task)));
}

/**
 * Every message a session here has yet to be shown, by session, for whoever
 * may wake one; and those on a task no one has. One to a session that ended
 * is under the one now running by its name, or else its own, ended. What was
 * read on another machine is known there.
 */
function allUnread(project, owns) {
  const me = machine().id;
  const live = new Map(people().map((p) => [p.session, p]));
  const held = new Map(tasks(project).map((t) => [t.id, t]));
  const sessions = new Map(), loose = new Map();
  const by = db().prepare('SELECT session FROM board_reads WHERE entry = ?');
  for (const r of db().prepare("SELECT * FROM board_entries WHERE kind = 'message' AND (? IS NULL OR project = ?) ORDER BY at, n").all(project, project)) {
    const m = shown(r), t = held.get(r.task), read = by.all(r.id).map((x) => x.session);
    let to = null;
    if (r.to_session) {
      if (m.there !== me) continue;
      to = live.get(r.to_session) ?? [...live.values()].find((p) => p.machine === me && p.project === r.project && p.name === r.to_name)
        ?? { session: r.to_session, name: r.to_name, project: r.project, ended: true };
      if (to.ended && read.length) continue;
    } else if (!t) continue;
    else if (t.holder) {
      if (t.holder.machine !== me || t.holder.session === r.session) continue;
      to = live.get(t.holder.session) ?? { ...t.holder, project: r.project, ended: true };
    } else {
      if (homeOf(t.id) !== me || read.length) continue;
      if (!loose.has(t.id)) loose.set(t.id, { task: t.id, title: t.title, project: t.project, ref: t.ref, entries: [] });
      loose.get(t.id).entries.push(m);
      continue;
    }
    if (read.includes(to.session)) continue;
    if (!sessions.has(to.session)) sessions.set(to.session, { session: to.session, name: to.name, project: to.project, owner: owns(to.session) ? 'director' : 'owner', running: !to.ended, entries: [] });
    sessions.get(to.session).entries.push(m);
  }
  return { sessions: [...sessions.values()], tasks: [...loose.values()] };
}

/* --- asked for ---------------------------------------------------------------------- */

/**
 * Do one thing on the board for `who`. `remote(machine, op)` asks a synced
 * machine's tracker, for a task that is settled there; `owns(id)` says a
 * session is the director's.
 */
export async function board(op, who, b = {}, { remote = null, owns = () => false } = {}) {
  if (op === 'settings') return who.kind === 'owner' ? setBoard(b) : no(403, 'only the owner turns a board on or off, or says who may message whom');
  const project = who.kind === 'session' ? who.project : b.project ?? null;
  const on = (p) => (isOn(p) ? p : no(409, p ? `the board is off for ${p}` : 'project: which one'));
  const me = who.kind === 'session' ? { session: who.session, name: who.name, machine: who.machine } : null;

  const settle = async (what, body) => {
    const home = homeOf(taskOf(body.task).id);
    if (home === machine().id) return change(what, who, body);
    if (!remote) no(409, 'that task is settled on another machine');
    const { made } = await remote(home, { ask: 'board', what, who, body });
    // Kept at once: the sync brings the same entries, and an entry is stored once.
    await inTx(() => { for (const r of made) importEntry(home, r); });
    return made;
  };
  const about = (extra = {}) => { const t = taskOf(b.task); on(t.project); if (who.kind === 'session' && t.project !== who.project) no(403, `that task is ${t.project}'s`); return { project: t.project, task: t.id, ...extra }; };
  const add = (e) => inTx((d) => shown(write(d, who, e)));

  switch (op) {
    case 'tasks': return { tasks: tasks(project && on(project), !!b.all), ...(who.kind === 'session' ? { unreadCount: unread(who).length } : { unread: allUnread(project, owns) }) };
    case 'task': {
      const { task } = about();
      return { task: taskOf(task), entries: db().prepare('SELECT * FROM board_entries WHERE task = ? ORDER BY at, n').all(task).map(shown) };
    }
    case 'add': {
      const doc = { title: text(b.title, 'title', 200), detail: text(b.detail, 'detail', 20_000, false), commit: sha(b.commit) };
      const ref = text(b.ref, 'ref', 200, false);
      return inTx((d) => {
        // A planner asking again, its answer lost, gets the task it made.
        const had = ref && d.prepare("SELECT * FROM board_entries WHERE kind = 'task' AND project = ? AND ref = ?").get(on(project), ref);
        return shown(had || write(d, who, { kind: 'task', project: on(project), ref, seq: 1, doc }));
      });
    }
    case 'claim': {
      let holder = me;
      if (!holder) {
        const s = people().find((p) => p.session === b.session) ?? no(404, 'session: one that is running');
        holder = { session: s.session, name: s.name, machine: s.machine };
      }
      await settle('claim', { task: b.task, takeover: b.takeover === true, holder });
      return board('task', who, { task: b.task }, { remote, owns });
    }
    case 'result': return add({ kind: 'result', ...about(), doc: { ...command(b, 20_000), commit: sha(b.commit), ran: b.ran === true } });
    case 'decide': {
      const where = b.task ? about() : { project: on(project) };
      return add({ kind: 'decision', ...where, doc: { text: text(b.text, 'text', 4000), why: text(b.why, 'why', 4000, false) } });
    }
    case 'say': {
      const doc = { text: text(b.text, 'text', 20_000) };
      const ref = text(b.ref, 'ref', 200, false);
      if (!!b.to === !!b.task) no(400, 'to a session or on a task: one of them');
      const p = b.task ? null : recipient(who, b.to);
      const e = p ? { project: p.project, to: p, doc: { ...doc, there: p.machine } } : { ...about(), doc };
      return inTx((d) => {
        const had = ref && d.prepare("SELECT * FROM board_entries WHERE kind = 'message' AND project = ? AND ref = ?").get(e.project, ref);
        const m = had || write(d, who, { kind: 'message', ref, ...e });
        // As /type answers: it is kept until its session next works, and is only typed by whoever wakes one.
        const sent = !!d.prepare('SELECT 1 FROM board_reads WHERE entry = ?').get(m.id);
        return { ...shown(m), sent, queued: !sent, held: null };
      });
    }
    case 'handoff': {
      const t = taskOf(b.task);
      if (!Array.isArray(b.commands) || b.commands.length > 20) no(400, 'commands: those run, each with what it printed, at most 20 (an empty list if none was)');
      const failed = b.failed === true;
      const doc = {
        request: text(b.request ?? [t.title, t.detail].filter(Boolean).join('\n\n'), 'request', 20_200), commit: sha(b.commit) ?? no(400, 'commit: the one to go on from'),
        commands: b.commands.map((c) => command(c, Math.floor(24_000 / b.commands.length))), ruledOut: texts(b.ruledOut, 'ruledOut'), open: texts(b.open, 'open'),
        failed, log: { session: who.session ?? null, machine: who.machine ?? machine().id },
        // A failed attempt's explanation is the thing its successor trusts too much.
        ...(b.diagnosis ? { diagnosis: { text: text(b.diagnosis, 'diagnosis', 4000), verified: failed ? false : null } } : {}),
      };
      const [made] = await settle('handoff', { task: b.task, doc });
      return shown(made);
    }
    case 'finish': {
      if (!['done', 'dropped', 'released'].includes(b.outcome)) no(400, 'outcome: done, dropped or released');
      const [made] = await settle('finish', { task: b.task, outcome: b.outcome, note: text(b.note, 'note', 4000, false), commit: sha(b.commit) });
      return shown(made);
    }
    case 'inbox': {
      if (!me) return { unread: allUnread(project && on(project), owns) };
      return { messages: unread(who).map(shown) };
    }
    // Apart from reading them, so a message whose reader died before showing it comes again.
    case 'read': {
      if (!me || !Array.isArray(b.ids)) no(400, 'ids: the messages shown');
      const ids = new Set(b.ids);
      return inTx((d) => {
        const now = unread(who).filter((m) => ids.has(m.id));
        for (const m of now) d.prepare('INSERT OR IGNORE INTO board_reads (entry, session, at) VALUES (?,?,?)').run(m.id, who.session, Date.now());
        return { read: now.map((m) => ({ id: m.id, ref: m.ref, task: m.task })) };
      });
    }
    case 'people': return { sessions: people().filter((p) => isOn(p.project) && p.session !== who.session && (who.kind !== 'session' || mayMessage(who, p))).map(({ cwd, ...p }) => p) };
    default: return no(404, `${String(op).slice(0, 40)}: not something the board does`);
  }
}

/** A synced machine's tracker, asking to settle a task made here: for someone there, whoever it says that is. */
export async function boardFor(asked, from) {
  const { what, who, body } = tidy(asked, lines);
  if (!['claim', 'handoff', 'finish'].includes(what) || !['session', 'director', 'owner'].includes(who?.kind)) no(400, 'not something settled here');
  return { made: await change(what, { ...who, machine: from, via: from }, body) };
}

/** Every entry after a cursor, for the owner's or the director's service. A cursor of an index made anew starts over. */
export function entriesSince(after, limit) {
  const { epoch } = machine();
  const at = String(after ?? '');
  const n = at.startsWith(`${epoch}.`) ? Number(at.slice(epoch.length + 1)) || 0 : 0;
  const rows = db().prepare('SELECT * FROM board_entries WHERE n > ? ORDER BY n LIMIT ?').all(n, limit);
  return { machine: machine().id, entries: rows.map(shown), next: `${epoch}.${rows.at(-1)?.n ?? n}` };
}
