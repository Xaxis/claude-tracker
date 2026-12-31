import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, ensureDataDir } from './paths.js';
import { db } from './db.js';
import { projectOf } from './machine.js';
import { checkChoices, checkReady, DRIVEN, driverOf, whoIs, whyReadOnly } from './providers/index.js';
import { handoff } from './handoff.js';

/**
 * Going on with another provider. When a session stops on its usage limit and
 * every account it could go on with is out for longer than the owner is
 * willing to wait, the work goes on with the provider the owner chose: asked
 * about first, or by itself. Off until the owner turns it on, for everything or
 * for one project, whose own setting wins.
 *
 * Which account of a provider's own a session uses is failover.js's, and comes
 * first: this only reads that nothing is left there. What a limit looks like and
 * who else is in the pool are each provider's `session` to say.
 *
 * The first session is stopped, and seen to have ended, before the next is
 * started, so two never write in one folder. Work moves once: one started here
 * waits for its limit like any other. Nothing moves back: new work starts
 * where it is asked to.
 *
 * A move's status:
 *   asked      the owner has been asked, and not answered: it waits
 *   waits      the owner said to wait
 *   stopping   the first session is being ended
 *   starting   the next is being started, or not up yet (`why` says what it waits on)
 *   moved      it went on in `to.session`
 *   failed     it could not be: `why`. The first session's conversation is there to go on with
 *   over       nothing to decide any more: `why`
 */
export class FallbackError extends Error { constructor(status, message) { super(message); this.status = status; } }
const no = (status, message) => { throw new FallbackError(status, message); };

/* --- what the owner has set ---------------------------------------------------- */

export const SETTINGS = path.join(DATA_DIR, 'fallback.json');
const MODES = ['off', 'ask', 'auto'];
const WAIT_MIN = 60;
const OFF = { mode: 'off', provider: null, model: null, effort: null, waitMin: WAIT_MIN };

export function fallbackSettings() {
  let s = null;
  try { s = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); } catch { /* never set */ }
  return { overall: { ...OFF, ...s?.overall }, projects: s?.projects ?? {} };
}
/** What holds for a project: its own, or the overall one. */
export const settingFor = (project, s = fallbackSettings()) => (project && Object.hasOwn(s.projects, project) ? s.projects[project] : s.overall);
const anyOn = (s = fallbackSettings()) => [s.overall, ...Object.values(s.projects)].some((x) => x.mode !== 'off');

/**
 * Set it, overall or for `project`: { mode, provider, model, effort?, waitMin? }.
 * `mode: null` takes a project's own away. On, it always says which provider
 * and model, and only one that could take the work now.
 */
export async function setFallback({ project = null, mode, provider = null, model = null, effort = null, waitMin = WAIT_MIN } = {}) {
  if (project != null && (typeof project !== 'string' || !/^[\w.@+-]{1,100}$/.test(project))) no(400, 'project: its name, as the dashboard shows it');
  if (mode === null && project == null) no(400, 'mode: null takes away a project\'s own setting: name the project');
  if (mode !== null && !MODES.includes(mode)) no(400, `mode: one of ${MODES.join(', ')}`);
  let next = null;
  if (mode === 'off') next = { ...OFF };
  else if (mode) {
    const p = DRIVEN.find((x) => x.id === provider) ?? no(400, `provider: one of ${DRIVEN.map((x) => x.id).join(', ')}`);
    if (typeof model !== 'string' || !/^[A-Za-z0-9._[\]-]{1,64}$/.test(model)) no(400, `model: which of ${p.session.who}'s it may go to`);
    if (effort != null && typeof effort !== 'string') no(400, 'effort: a level, or left out');
    if (!Number.isInteger(waitMin) || waitMin < 0 || waitMin > 7 * 24 * 60) no(400, 'waitMin: minutes, at most a week');
    try { await checkReady(p); } catch (err) { no(409, err.message); }
    const why = await whyReadOnly(p, { model, effort });
    if (why) no(409, `${p.session.who} can't take over work: ${why}`);
    try { await checkChoices(p, { model, effort }); } catch (err) { no(400, err.message); }
    next = { mode, provider: p.id, model, effort, waitMin };
  }
  const s = fallbackSettings();   // read again: it may have changed while the provider was asked
  if (project == null) s.overall = next; else if (next) s.projects[project] = next; else delete s.projects[project];
  ensureDataDir();
  const tmp = `${SETTINGS}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, SETTINGS);
  return fallbackSettings();
}

/* --- moves ------------------------------------------------------------------------ */

// Seconds between looks, and how long a session has been still before it is looked at: failover has had its turn by then (a test says sooner).
const [LOOK_S, STILL_S] = (process.env.CLAUDE_TRACKER_FALLBACK_S || '20,60').split(',').map(Number);
const END_MS = 60_000;              // a session told to exit is gone within this, or is left be
const START_MS = 15 * 60_000;       // one started is up within this, first questions and all
const KEPT_MS = 30 * 24 * 3600e3;
const LATEST = 5;                   // turns a handoff is made from, beside the first

const day = (t) => new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A move as the API shows it. */
const shown = (r) => ({
  id: r.id, at: r.at, changed: r.changed, project: r.project, cwd: r.cwd, status: r.status, why: r.why, mode: r.mode, until: r.until, owner: r.owner,
  from: { provider: r.from_provider, session: r.from_session, tmux: r.name },
  to: { provider: r.to_provider, model: r.model, effort: r.effort, session: r.to_session, tmux: r.to_tmux },
});

/**
 * `sessions()` those here, null before the first look; `act(op)` the panes'
 * actions; `standing()` { overview, live }, what is known of every account;
 * `director` its way to read, stop and start one (director.js, carry);
 * `bridge` Slack; `tell(title, text)` the owner.
 */
export function startFallback({ sessions, act, standing, director, bridge, tell, wake = () => {}, log = () => {} }) {
  const d = db();
  const q = {
    get: d.prepare('SELECT * FROM moves WHERE id = ?'),
    list: d.prepare('SELECT * FROM moves ORDER BY at DESC LIMIT 100'),
    of: d.prepare('SELECT * FROM moves WHERE from_session = ? ORDER BY at DESC LIMIT 1'),
    into: d.prepare('SELECT 1 FROM moves WHERE to_session = ?'),
    going: d.prepare("SELECT * FROM moves WHERE status IN ('stopping', 'starting') ORDER BY at"),
    asked: d.prepare("SELECT * FROM moves WHERE status = 'asked' ORDER BY at"),
    add: d.prepare(`INSERT INTO moves (id, at, changed, project, cwd, from_provider, from_session, name, owner, to_provider, model, effort, until, mode, status, why, socket)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    prune: d.prepare("DELETE FROM moves WHERE at < ? AND status NOT IN ('stopping', 'starting')"),
  };
  const looked = new Map();    // session id -> { at, read, failure }: what its last turn ended on, while it stays still; none is looked for again, as it may not have been written yet
  const under = new Set();     // moves being carried out now
  let looking = false;

  function set(id, patch) {
    const keys = Object.keys(patch);
    d.prepare(`UPDATE moves SET ${keys.map((k) => `${k} = ?`).join(', ')}, changed = ? WHERE id = ?`).run(...keys.map((k) => patch[k]), Date.now(), id);
    const r = q.get.get(id);
    if (patch.status) director.told('fallback', shown(r));
    if (patch.status && r.posted) bridge.settleMove(JSON.parse(r.posted), said(r)).catch((err) => log(`fallback: ${err.message}`));
    return r;
  }
  const target = (r) => `${whoIs(r.to_provider)} (${r.model}${r.effort ? `, ${r.effort}` : ''})`;
  const where = (r) => r.name ?? r.project;
  const back = (r) => driverOf(r.from_provider)?.resume?.(r.from_session);
  /** What became of it, in a sentence. */
  function said(r) {
    const first = `${whoIs(r.from_provider)} in ${where(r)}`;
    switch (r.status) {
      case 'asked': return `${first} is out of usage on every account${r.until ? ` until ${day(r.until)}` : ''}. Should ${target(r)} go on with it? With no answer, it waits.`;
      case 'waits': return `${first} waits for its limit${r.until ? `, until ${day(r.until)}` : ''}: you said so.`;
      case 'stopping': case 'starting': return `${first} is out of usage: ${target(r)} is taking over${r.why ? ` - ${r.why}` : ''}.`;
      case 'moved': return `${first} ran out of usage${r.until ? ` until ${day(r.until)}` : ''}, so ${target(r)} went on with it${r.to_tmux ? `, in tmux session ${r.to_tmux}` : ''}.`;
      case 'failed': return `${first} is out of usage, and ${target(r)} could not take over: ${r.why}.${back(r) ? ` To go on where it was, in ${r.cwd}: ${back(r)}` : ''}`;
      default: return `${first}: nothing to decide any more - ${r.why}.`;
    }
  }

  const running = (id) => (sessions() ?? []).find((s) => s.sessionId === id) ?? null;
  const placeOf = (s) => s.home ?? s.cwd;

  /** What its last turn ended on, when that is its account's limit. */
  async function limitOf(s) {
    const had = looked.get(s.sessionId);
    if (had && had.at === s.statusAt && (had.failure || Date.now() - had.read < 60_000)) return had.failure;
    const t = await director.turns(s.sessionId, 1);
    const f = t?.last.at(-1)?.error ?? null;
    const failure = f && driverOf(s.provider).limited(f) ? f : null;
    looked.set(s.sessionId, { at: s.statusAt, read: Date.now(), failure });
    if (looked.size > 500) looked.delete(looked.keys().next().value);
    return failure;
  }

  /** Whether it stands still on its limit with nothing left in its pool, and until when: { until } or { why } not. */
  async function out(s, now = Date.now()) {
    if (s.status !== 'idle' || !s.controllable) return { why: s.controllable ? 'it is at work' : 'it can\'t be typed into' };
    const failure = await limitOf(s);
    if (!failure) return { why: 'it went on, or was asked something else' };
    const agent = driverOf(s.provider);
    const pool = agent.pool ? await agent.pool(s.sessionId, standing(), now) : { out: !(failure.resetsAt <= now), until: failure.resetsAt ?? null };
    return pool.out ? { until: pool.until } : { why: 'an account of its own has room again' };
  }

  /** Why the provider chosen can't take this one's work; null when it can. */
  async function unable(s, to) {
    const p = DRIVEN.find((x) => x.id === to.provider);
    if (!p) return `there is no ${to.provider} here`;
    try { await checkReady(p); await checkChoices(p, to); } catch (err) { return err.message; }
    const why = await whyReadOnly(p, { dir: placeOf(s), model: to.model, effort: to.effort, asks: !director.owns(s.sessionId) });
    return why ? `${p.session.who} can only read there: ${why}` : director.cannot(s.sessionId, p);
  }

  /** What the owner may be typing in: something in its input box, or a terminal on it used in the last minutes. */
  const inUse = async (s) => (await act({ op: 'used', sessionId: s.sessionId })).used;

  function begin(s, project, to, until, status, why = null) {
    const id = crypto.randomBytes(6).toString('hex'), now = Date.now();
    q.prune.run(now - KEPT_MS);
    q.add.run(id, now, now, project, placeOf(s), s.provider, s.sessionId, s.tmux ?? null, director.owns(s.sessionId) ? 'director' : 'owner', to.provider, to.model, to.effort, until, to.mode, status, why, s.socket ?? null);
    const r = q.get.get(id);
    director.told('fallback', shown(r));
    return r;
  }

  async function look() {
    const all = fallbackSettings();
    for (const r of q.going.all()) if (!under.has(r.id)) await carry(r);
    // One asked about: said to be over once there is nothing left to answer.
    for (const r of q.asked.all()) {
      const s = running(r.from_session);
      const o = !s ? { why: 'it has ended' } : settingFor(r.project, all).mode === 'off' ? { why: 'you turned this off' } : await out(s);
      if (o.why) set(r.id, { status: 'over', why: o.why });
    }
    if (!anyOn(all)) return;
    wake();
    // One that can't be read or typed into holds up none of the rest.
    for (const s of sessions() ?? []) await consider(s, all).catch((err) => log(`fallback: ${s.sessionId}: ${err.message}`));
  }

  async function consider(s, all, now = Date.now()) {
    // Only one a tmux pane reaches, that has been still a while.
    if (!s.pane || !s.controllable || s.status !== 'idle' || now - (s.statusAt ?? now) < STILL_S * 1000) return;
    const project = projectOf(placeOf(s)), to = settingFor(project, all);
    if (to.mode === 'off' || to.provider === s.provider || q.into.get(s.sessionId)) return;
    const before = q.of.get(s.sessionId);
    if (before && before.status !== 'over' && (before.until ? before.until > now : now - before.at < 24 * 3600e3)) return;   // settled for as long as this lasts
    const o = await out(s, now);
    if (o.why) return;
    // Not said until when: it has waited that long itself.
    if ((o.until ? o.until - now : now - s.statusAt) <= to.waitMin * 60_000) return;
    const why = await unable(s, to);
    if (why) { tellOf(begin(s, project, to, o.until, 'failed', why)); return; }
    if (await inUse(s)) return;
    if (to.mode === 'ask') await ask(begin(s, project, to, o.until, 'asked'));
    else await carry(begin(s, project, to, o.until, 'stopping'));
  }

  async function ask(r) {
    try {
      const at = await bridge.askMove(r.id, said(r), whoIs(r.to_provider));
      if (at) { set(r.id, { posted: JSON.stringify(at) }); return; }
    } catch (err) { log(`fallback: ${err.message}`); }
    tell('Out of usage: go on elsewhere?', `${said(r)} To answer: claude-tracker fallback move ${r.id}`);
  }
  const TITLES = { moved: 'Went on with another provider', failed: 'Could not go on with another provider', starting: 'Taking over needs you' };
  /** The owner is told how it went; one asked about in Slack is told where it was asked. */
  function tellOf(r) { if (!r.posted) tell(TITLES[r.status], said(r)); return r; }

  /** Carry a move on from where it stands: in one go, or after a restart. */
  async function carry(r) {
    if (under.has(r.id)) return;
    under.add(r.id);
    try {
      if (r.status === 'stopping') r = await stop(r);
      if (r.status === 'starting') r = await start(r);
    } catch (err) {
      tellOf(set(r.id, { status: 'failed', why: err.message }));
    } finally { under.delete(r.id); }
  }

  /** End the first session: only while it still stands on its limit and no one is at it. */
  async function stop(r) {
    const s = running(r.from_session);
    if (s) {
      const o = await out(s);
      if (o.why) return tellOf(set(r.id, { status: 'failed', why: `it was left as it is: ${o.why}` }));
      const why = await unable(s, { provider: r.to_provider, model: r.model, effort: r.effort });
      if (why) return tellOf(set(r.id, { status: 'failed', why }));
      if (await inUse(s)) return tellOf(set(r.id, { status: 'failed', why: 'someone is typing in it, so it was left as it is' }));
      if (!r.handoff) {
        const turns = await director.turns(s.sessionId, LATEST);
        r = set(r.id, { handoff: await handoff({ to: target(r), until: r.until, turns: turns ?? { total: 0, first: null, last: [] },
          from: { who: whoIs(s.provider), project: r.project, cwd: r.cwd, session: s.sessionId, transcript: director.transcript(s.sessionId) } }) });
      }
      await director.stop(s);
      const gone = () => { try { process.kill(s.pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; } };
      for (const end = Date.now() + END_MS; !(gone() && !running(s.sessionId)); await sleep(250)) {
        if (Date.now() > end) { director.unstop(s); return tellOf(set(r.id, { status: 'failed', why: 'it did not end when told to, so nothing was started beside it' })); }
      }
    } else if (!r.handoff) return tellOf(set(r.id, { status: 'failed', why: 'it ended before what it was doing could be read' }));
    else director.left(r.from_session, r.id);
    return set(r.id, { status: 'starting', why: null });
  }

  async function start(r) {
    const ref = `fallback-${r.id}-${r.tries}`;   // its own name for each try, so a restart never starts a second
    const had = director.started(r.owner, ref);
    if (!had?.pane) {   // never opened, or not known to be: asking again finds one that was
      const a = await director.start(r.owner, ref, { cwd: r.cwd, provider: r.to_provider, model: r.model, effort: r.effort, prompt: r.handoff, writes: true, name: (r.name ?? r.project ?? '').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40) || null }, r.socket);
      if (a.id) return done(r, a);
      const why = a.asks ? `it asks something before it starts, in tmux session ${a.tmux}` : null;
      const next = set(r.id, { to_tmux: a.tmux, status: 'starting', why });
      if (why) tell(TITLES.starting, said(next));
      return next;
    }
    if (had.session) return done(r, { id: had.session, tmux: had.tmux });
    const x = Date.now() - had.at > 10_000 ? await director.early(had) : { state: 'starting' };   // its shell shows first, for a moment
    if (x.state === 'ended') throw new Error(x.why);
    if (Date.now() - had.at > START_MS) throw new Error(`${whoIs(r.to_provider)} did not come up`);
    return r;
  }
  const done = (r, { id, tmux }) => tellOf(set(r.id, { status: 'moved', why: null, to_session: id, to_tmux: tmux, handoff: null }));

  /** The owner's answer, from Slack or with the owner's key: move it, or let it wait. A failed one may be tried again. */
  async function answer(id, move) {
    const r = q.get.get(String(id)) ?? no(404, 'no such move');
    if (typeof move !== 'boolean') no(400, 'move: true to have it go on there, false to let it wait');
    const may = move ? ['asked', 'waits', 'failed'] : ['asked'];
    if (under.has(r.id) || !may.includes(r.status)) no(409, said(r));
    if (!move) return shown(set(r.id, { status: 'waits' }));
    const s = running(r.from_session);
    // One stopped already goes on to the start; a start that failed is asked for afresh.
    if (!s && !r.handoff) { if (r.status === 'asked') set(r.id, { status: 'over', why: 'it has ended' }); no(409, 'that session has ended'); }
    if (s) {
      const o = await out(s);
      if (o.why) { if (r.status === 'asked') set(r.id, { status: 'over', why: o.why }); no(409, `not moved: ${o.why}`); }
      if (await inUse(s)) no(409, 'someone is typing in it');
    }
    const next = set(r.id, { status: s ? 'stopping' : 'starting', why: null, tries: r.tries + 1, ...(s ? { handoff: null } : {}) });
    carry(next);
    return shown(next);
  }

  const timer = setInterval(() => {
    if (looking || (!anyOn() && !q.going.get() && !q.asked.get()) || !sessions()) { if (anyOn()) wake(); return; }
    looking = true;
    look().catch((err) => log(`fallback: ${err.message}`)).finally(() => { looking = false; });
  }, LOOK_S * 1000);
  timer.unref?.();

  return {
    answer,
    state: () => ({ settings: fallbackSettings(), moves: q.list.all().map(shown) }),
    /** Whether the sessions here are to be followed for this. */
    wanted: () => anyOn() || !!q.going.get() || !!q.asked.get(),
    acting: () => under.size > 0,
    stop() { clearInterval(timer); },
  };
}
