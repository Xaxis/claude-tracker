import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { workedIn, build } from './api.js';
import { kept } from './board.js';
import { db } from './db.js';
import { isLoopback } from './hosts.js';
import { gitTop } from './machine.js';
import { panels } from './link-panels.js';
import { PROJECT_ROOTS } from './panes.js';
import { REPO_DIR } from './paths.js';
import { machine } from './replica.js';
import { UUID, judge, letters } from './signed.js';
import { DIR, call, distrust, endLink, isUsed, keyOf, keys, levelOf, linkOf, noteAsked, pruneUsed, setSeen, shown, trust, use, whyNot } from './link-store.js';

/**
 * This machine linked to Overlook: it says what runs here, and does what a
 * browser it trusts has signed. Off until the owner links it at the machine
 * (link-client.js), and nothing is sent until then. It only ever calls out.
 *
 * Overlook is not trusted to ask for anything. It carries commands, and each is
 * judged here by its signature against this machine's own list (signed.js); a
 * browser gets onto that list at the machine, or by the signature of one on it
 * that may. What Overlook says by itself can take trust away, have it call
 * sooner, and have git here compare commits, and no more. The contract is
 * Overlook's docs/machines.md.
 *
 * What may be done goes the way the owner's key does in the local API
 * (director.js), with the same refusals.
 */

const QUICK = Number(process.env.CLAUDE_TRACKER_LINK_MS);      // ms, for a test
const TICK = QUICK || 2000;              // between looks while a page is open on a session here; five times that otherwise
const SECOND = QUICK ? QUICK / 3 : 1000; // of what Overlook says to wait between asks for work
const AGAIN = QUICK ? 200 : 5000, AGAIN_MOST = QUICK ? 1000 : 5 * 60_000;   // after a failure, doubling
const SAY_ALL = 60_000;                  // what runs here is said again this often, changed or not
const PROVIDERS = 10 * 60_000, FOLDERS = 60_000, PAGES = QUICK || 30_000, PAGE = 100;
const PANELS = QUICK || 5000;             // between panels, while someone looks at them
const TURNS = 8, FOCUSED = 3;
const GIT_MS = 20_000, ANSWERED_MS = 30_000;

/* --- what leaves --------------------------------------------------------------- */

const text = (v, n) => (v == null ? null : kept(v).slice(0, n));
const iso = (v) => { const d = new Date(v ?? NaN); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };

/** A session at "state": that it exists, how it stands, its folder's name, what it carries and has cost. `controllable` only because Overlook reads none without it. */
const bare = (s) => ({
  id: s.id, state: s.state, cwd: path.basename(s.cwd ?? '') || null, controllable: !!s.controllable,
  context: Number.isFinite(s.context?.tokens) && Number.isFinite(s.context?.percent) ? { tokens: s.context.tokens, percent: s.context.percent } : null,
  costUsd: Number.isFinite(s.costUsd) ? s.costUsd : null,
});
const whole = (s) => ({
  ...bare(s), cwd: text(s.cwd, 2000), name: text(s.name, 200), title: text(s.title, 500),
  waiting: s.waiting && { title: text(s.waiting.title, 500) ?? '', text: text(s.waiting.text, 4000) ?? '', choices: (s.waiting.choices ?? []).slice(0, 9).map((c) => ({ key: text(c.key, 4), label: text(c.label, 500) })) },
  startedAt: iso(s.startedAt), lastActivityAt: iso(s.lastActivityAt),
});
const turn = (t) => ({
  n: t.n, at: iso(t.at), prompt: text(t.prompt, 2000), answer: text(t.answer, 4000), done: !!t.done,
  tools: (t.tools ?? []).slice(-30).map((x) => ({ verb: text(x.verb, 40) ?? '', what: text(x.what, 300) ?? '' })),
  ...(t.interrupted ? { interrupted: true } : {}),
  ...(t.error ? { error: { kind: text(t.error.kind, 60) ?? 'error', ...(Number.isFinite(t.error.resetsAt) ? { resetsAt: t.error.resetsAt } : {}) } } : {}),
});
const OPEN = {
  turns: (v) => v.map((x) => ({ id: x.id, turns: x.turns.map(turn) })),
  panels: (v) => v,                      // made for it, in link-panels.js
  providers: (v) => v, boardSettings: (v) => v, fallback: ({ settings, moves }) => ({ settings, moves }),
  checkouts: (v) => v, folders: (v) => v,
  board: ({ next, entries }) => ({ next, entries }), outcomes: ({ next, outcomes }) => ({ next, outcomes }),
};
/** All that may go to Overlook of `all`, at this level. Every report goes through here last, and a part not named here stays. */
export function leaves(level, all) {
  const open = level === 'conversation' || level === 'screen';
  const out = { level, name: shown(all.name, 60) || 'machine', versions: all.versions, keys: all.keys.map(({ id, may }) => ({ id, may })), sessions: all.sessions.map(open ? whole : bare) };
  if (open) for (const [k, fn] of Object.entries(OPEN)) if (all[k] != null) out[k] = fn(all[k]);
  return out;
}

/* --- what Overlook asks of git ---------------------------------------------------- */

const isSha = (v) => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);
/**
 * Which of `deploys`, oldest first, is the first with `commit` in it: its id, or
 * null when none is known to be. Git reads only the objects of a checkout of
 * that name here, from a folder of its own: nothing the repository configures
 * is read, no hook is run, nothing is fetched and no shell is involved.
 */
export async function findDeploy({ commit, repo, checkout, deploys }, tops) {
  const list = Array.isArray(deploys) ? deploys.slice(0, 100) : [];
  if (!isSha(commit) || list.some((d) => typeof d?.id !== 'string' || !isSha(d.commit))) throw new Error('not commits');
  const own = path.join(DIR, 'git');
  for (const d of ['objects', 'refs']) fs.mkdirSync(path.join(own, d), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(own, 'HEAD'), 'ref: refs/heads/none\n');
  const carries = (objects, sha) => new Promise((resolve) => {
    execFile('git', ['merge-base', '--is-ancestor', commit, sha], {
      cwd: own, timeout: GIT_MS, killSignal: 'SIGKILL',
      env: { PATH: process.env.PATH, GIT_DIR: own, GIT_OBJECT_DIRECTORY: objects, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    }, (err) => resolve(!err ? true : err.code === 1 ? false : null));
  });
  const name = checkout ?? String(repo ?? '').split('/').pop();
  const end = Date.now() + 3 * GIT_MS;
  for (const top of tops) {
    if (path.basename(top) !== name) continue;
    const objects = [path.join(top, '.git', 'objects'), path.join(top, 'objects')].find((p) => fs.existsSync(p));
    if (!objects || !(await carries(objects, commit))) continue;   // another repository of that name
    for (const d of list) {
      const has = Date.now() < end ? await carries(objects, d.commit) : null;
      if (has) return d.id;
      if (has === null) return null;   // not here, so a later one may not be the first
    }
    return null;
  }
  return null;
}

/* --- the service's part -------------------------------------------------------------- */

const version = (() => { try { return JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8')).version; } catch { return '0'; } })();
/** The token is no good any more, said by what reads tokens: a 401 from a sign-in page or a proxy in front is a failure like others. */
const ended = (err) => err.status === 401 && ['ended', 'unauthorized'].includes(err.code);
const list = (v) => (Array.isArray(v) ? v : []);
const between = (v, min, max, dflt) => (Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : dflt);

/** `local`: the sessions here and the owner's way to them (director.js, `linked`). */
export function startLink({ local, log = () => {} }) {
  let on = null;          // the link being kept up, and all that is known of it
  let stopped = false, wake = () => {}, pruned = 0;
  /** Until then, or until there is something to tell or ask for. */
  const rest = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); wake = () => { clearTimeout(t); resolve(); }; });

  const begin = (link) => ({
    link, due: 0, workAt: 0, toldAt: 0, tellAt: 0, tellFails: 0, unsaid: null, fails: 0, since: null, error: null, notice: null, dropped: '',
    said: new Map(), level: null, focused: [], wall: false, panels: false, panelsAt: 0, cursors: {}, caps: {}, pagesAt: 0, folders: [],
    handed: new Map(),    // command id -> { signed, outcome }, null until there is one: the same again is answered the same
    owed: new Map(),      // command or job id -> what to answer
    turns: new Map(),     // what is being done, by session: in the order asked
    jobs: new Set(),      // those looked up, until their answer is taken
    ws: null,
  });

  async function loop() {
    while (!stopped) {
      const link = linkOf();
      if (!link || link.ended) { leave(); await rest(QUICK || 3000); continue; }
      if (on?.link.token !== link.token) { leave(); on = begin(link); }
      if (Date.now() - pruned > 3600e3) { pruned = Date.now(); pruneUsed(); }
      const me = on;
      let wait = 0;
      try {
        await answer(me);
        if (Date.now() >= me.due) await work(me);
        await report(me);
        if (me.fails) log('Overlook: reached again');
        Object.assign(me, { fails: 0, since: null, error: null });
      } catch (err) {
        if (ended(err)) {
          endLink(link, err.message);
          log(`Overlook: this machine is no longer connected: ${err.message} Nothing more is sent. Sessions here go on as they were.`);
          leave();
          continue;
        }
        wait = err.retryAfter ? between(err.retryAfter * 1000, 1000, 15 * 60_000) : Math.min(AGAIN_MOST, AGAIN * 2 ** me.fails) * (0.75 + Math.random() / 2);
        me.fails = Math.min(20, me.fails + 1);
        me.since ??= Date.now();
        const why = whyNot(err);
        if (why !== me.error) log(`Overlook: ${why}`);
        me.error = why;
      }
      note(me);
      // While it fails nothing cuts the wait short but being unlinked, or linked anew.
      if (me.fails) for (const end = Date.now() + wait; !stopped && Date.now() < end && linkOf()?.token === link.token;) await rest(Math.min(end - Date.now(), 3000));
      else if (!me.owed.size) await rest(Math.max(10, Math.min(TICK, me.due - Date.now())));
    }
  }
  function leave() { on?.ws?.close(); on = null; }

  /**
   * Telling what runs here, apart from being asked: a report that can't be made,
   * or that Overlook won't take, would otherwise hold up commands until they
   * had run out. Only what stops every call stops both.
   */
  async function report(me) {
    if (Date.now() < me.tellAt) return;
    try { await tell(me); Object.assign(me, { tellAt: 0, tellFails: 0, unsaid: null }); } catch (err) {
      if (ended(err) || err.status === 429 || err.status >= 500 || err.cause || err.name === 'TimeoutError') throw err;
      me.tellAt = Date.now() + Math.min(AGAIN_MOST, AGAIN * 2 ** me.tellFails);
      me.tellFails = Math.min(20, me.tellFails + 1);
      const why = `the last report was not sent or not taken: ${whyNot(err)}`;
      if (why !== me.unsaid) log(`Overlook: ${why}`);
      me.unsaid = why;
    }
  }

  /** For `link --status`: written when it changes, and once a minute. */
  function note(me) {
    const now = { error: me.error, since: me.since, notice: me.notice, dropped: me.unsaid ?? (me.dropped || null) };
    const key = JSON.stringify(now);
    if (me.noted === key && Date.now() - me.notedAt < 60_000) return;
    Object.assign(me, { noted: key, notedAt: Date.now() });
    if (!me.error) me.okAt = Date.now();
    try { if (linkOf()?.machine === me.link.machine) setSeen({ at: me.okAt ?? null, ...now }); } catch (err) { log(`Overlook: ${err.message}`); }
  }

  /* --- what is running here --------------------------------------------------- */

  const costs = new Map();   // session -> { at, usd }
  const cost = db().prepare('SELECT (SELECT SUM(cost_usd) FROM events WHERE session_id = ?) a, (SELECT SUM(cost_usd) FROM agent_calls WHERE session_id = ?) b');
  function costOf(id) {
    let c = costs.get(id);
    if (!c || Date.now() - c.at > 60_000) {
      const { a, b } = cost.get(id, id);
      c = { at: Date.now(), usd: a == null && b == null ? null : Math.round(((a ?? 0) + (b ?? 0)) * 100) / 100 };
      costs.set(id, c);
      if (costs.size > 500) costs.delete(costs.keys().next().value);
    }
    return c.usd;
  }

  let placesAt = 0, tops = [], checkouts = [];
  /** The checkouts here: where sessions worked this month, and those in the folders projects are kept in. */
  function places() {
    if (Date.now() - placesAt < FOLDERS) return;
    placesAt = Date.now();
    const inRoots = new Map();
    for (const r of PROJECT_ROOTS) {
      try { for (const e of fs.readdirSync(r, { withFileTypes: true })) if (!e.name.startsWith('.') && (e.isDirectory() || e.isSymbolicLink()) && e.name.length <= 100) inRoots.set(e.name, path.join(r, e.name)); } catch { /* not one here */ }
    }
    checkouts = [...inRoots.keys()].sort().slice(0, 2000);
    tops = [...new Set([...workedIn(), ...inRoots.values()].map(gitTop).filter(Boolean))];
  }

  /** What an open level adds, each part only once it has changed. */
  async function opened(me) {
    const all = {};
    if (me.providersAt == null || Date.now() - me.providersAt > PROVIDERS) {
      // Asking each provider what it has can take a while: it is said when known.
      me.providersAt = Date.now();
      local.ask('GET', ['providers']).then((r) => { me.providers = r.providers; }, (err) => log(`Overlook: providers: ${err.message}`));
    }
    all.providers = me.providers;
    all.fallback = await local.ask('GET', ['fallback']);
    all.boardSettings = (await local.ask('GET', ['board', 'settings'])).projects;
    places();
    all.checkouts = checkouts;
    const found = me.folders.filter((f) => f?.folder === null && UUID.test(f.project)).flatMap((f) => {
      const hits = tops.filter((t) => path.basename(t) === f.slug);
      return hits.length === 1 ? [{ project: f.project, folder: hits[0] }] : [];
    });
    if (found.length) all.folders = found.slice(0, 200);
    return all;
  }

  /** The board and the outcome log from where Overlook is in each, as much as there is room for. */
  async function pages(me, room, full) {
    const out = {}, most = room;
    const own = `${machine().id}:`;   // a task is settled on the machine it was made on: another's is that one's to tell
    for (const [what, field] of [['board', 'entries'], ['outcomes', 'outcomes']]) {
      const after = me.cursors?.[what] ?? null;
      for (let limit = PAGE; ; limit = Math.floor(limit / 2)) {
        const r = await local.ask('GET', [what], { query: { ...(after ? { after } : {}), limit: Math.max(1, limit) } });
        if (r.next === after) break;
        const page = { next: r.next, [field]: what === 'board' ? r.entries.filter((e) => e.id.startsWith(own)) : r.outcomes };
        const size = Buffer.byteLength(JSON.stringify(page));
        if (size > room && limit >= 1) continue;
        // One entry by itself is too long: for what is left here, so next time; or ever, and then it is gone past.
        if (size > room && most < full * 0.8) { me.more = true; break; }
        if (size > room) page[field] = [];
        else room -= size;
        out[what] = page;
        if (r[field].length >= limit) me.more = true;
        break;
      }
    }
    return out;
  }

  async function tell(me) {
    const now = Date.now();
    const busy = me.focused.length || me.wall || me.panels || me.more;
    // Never more than half the calls its plan allows.
    const pace = Math.max(busy ? TICK : TICK * 5, QUICK ? 0 : 120_000 / between(me.caps.perMinute, 10, 6000, 60));
    if (now - me.toldAt < pace) return;
    const sessions = await local.sessions();
    if (!sessions) return;   // not looked yet: to say none would end them all there
    const level = levelOf();
    if (level !== me.level) { me.said.clear(); me.level = level; }
    const open = level !== 'state';
    const at = build()?.id;
    const all = {
      name: machine().name, versions: { tracker: `${version}${/^[0-9a-f]{7,40}$/.test(at ?? '') ? `+${at.slice(0, 7)}` : ''}` }, keys: keys(),
      // Those that wait on someone first, should the plan take fewer.
      sessions: [...sessions].sort((a, b) => (b.state === 'waiting') - (a.state === 'waiting')).slice(0, between(me.caps.sessions, 1, 1000, 1000)).map((s) => ({ ...s, costUsd: costOf(s.id) })),
      ...(open ? await opened(me) : {}),
    };
    if (open && me.focused.length) {
      const ids = me.focused.filter((id) => sessions.some((s) => s.id === id)).slice(0, FOCUSED);
      all.turns = await Promise.all(ids.map(async (id) => ({ id, turns: await local.turns(id, TURNS).catch(() => []) })));
    }
    if (open && me.panels && now - me.panelsAt >= PANELS) {
      me.panelsAt = now;
      try { all.panels = panels(); } catch (err) { log(`Overlook: panels: ${err.message}`); }
    }
    const body = leaves(level, all);
    const news = {};
    for (const [k, v] of Object.entries(body)) {
      const s = JSON.stringify(v);
      if (me.said.get(k) !== s) news[k] = s;
      else if (k !== 'sessions' && k !== 'level') delete body[k];
    }
    const room = between(me.caps.bodyKb, 64, 8192, 256) * 1024 * 0.9;
    let size = Buffer.byteLength(JSON.stringify(body));
    for (const k of ['turns', 'panels', 'checkouts', 'providers', 'fallback']) if (size > room && body[k]) { delete body[k]; delete news[k]; size = Buffer.byteLength(JSON.stringify(body)); }
    if (open && (me.more || now - me.pagesAt > PAGES)) {
      me.more = false;
      me.pagesAt = now;
      Object.assign(body, leaves(level, { ...all, ...(await pages(me, room - size, room)) }), { sessions: body.sessions });
      for (const k of Object.keys(body)) if (!(k in news) && !['sessions', 'level', 'board', 'outcomes'].includes(k)) delete body[k];
    }
    if (!Object.keys(news).length && !body.board && !body.outcomes && now - me.toldAt < SAY_ALL) return;
    // Less let out, or unlinked, while this was put together.
    if (levelOf() !== level || linkOf()?.token !== me.link.token) return;
    const { body: r } = await call(me.link, 'POST', '/state', body);
    me.toldAt = Date.now();
    for (const [k, s] of Object.entries(news)) me.said.set(k, s);
    me.cursors = r.cursors ?? me.cursors;
    me.caps = r.limits ?? me.caps;
    me.notice = r.notice ? shown(r.notice, 300) : null;
    for (const id of list(r.forget)) forget(id);
    const dropped = list(r.dropped).map((x) => shown(x)).join('; ').slice(0, 500);
    if (dropped && dropped !== me.dropped) log(`Overlook: it did not keep all of it: ${dropped}`);
    me.dropped = dropped;
  }

  function forget(id) {
    const k = typeof id === 'string' ? keyOf(id) : null;
    if (k && distrust(id)) log(`Overlook: ${k.label} (${letters(id)}) was removed there, and is no longer obeyed`);
  }

  /* --- what is asked ------------------------------------------------------------- */

  async function work(me) {
    const { body: w } = await call(me.link, 'GET', '/work');
    me.workAt = Date.now();
    me.due = me.workAt + between(w.everySeconds, 10, 300, 30) * SECOND;
    me.cursors = w.cursors ?? me.cursors;
    me.caps = w.limits ?? me.caps;
    me.focused = list(w.watching?.focused);
    me.wall = !!w.watching?.wall;
    me.panels = w.watching?.panels === true;
    me.folders = list(w.folders);
    me.notice = w.notice ? shown(w.notice, 300) : null;
    for (const id of list(w.browsers?.ended)) forget(id);
    listen(me, w.nudge);
    const commands = list(w.commands).slice(0, 50);
    if (commands.length) {
      const all = await local.sessions();
      // Not looked yet: they are handed over again.
      if (!all) { me.due = me.workAt + 3 * SECOND; return; }
      const sessions = new Set(all.map((s) => s.id));
      for (const c of commands) take(me, c, sessions);
    }
    if (levelOf() !== 'state') for (const j of list(w.jobs).slice(0, 20)) job(me, j);
  }

  const owe = (me, id, outcome) => { me.owed.set(id, outcome); if (!me.fails) wake(); };
  async function answer(me) {
    for (const [id, outcome] of me.owed) {
      let taken = true;
      try { await call(me.link, 'POST', `/work/${id}`, outcome); } catch (err) {
        taken = false;
        if (!(err.status >= 400 && err.status < 500) || ended(err) || err.status === 429) throw err;
        if (err.status !== 409) log(`Overlook: it would not take an answer: ${err.message}`);   // 409: it has one
      }
      me.owed.delete(id);
      // A job whose answer isn't taken is handed over again, and not looked up again.
      if (taken) me.jobs.delete(id);
    }
  }

  /** One command: judged, its number kept, done, and answered. */
  function take(me, item, sessions) {
    if (typeof item?.id !== 'string' || !UUID.test(item.id)) return;
    const had = me.handed.get(item.id);
    // Its answer was lost on the way, or it is being done.
    if (had && had.signed === item.signed) { if (had.outcome) owe(me, item.id, had.outcome); return; }
    const { no, command: c, key } = judge({ id: me.link.machine, workspace: me.link.workspace.id, key: keyOf, used: isUsed, sessions }, item);
    const settle = ({ error, ...outcome }) => {
      // At "state", why it failed may quote what is on a screen.
      if (error && levelOf() !== 'state') outcome.error = error;
      me.handed.set(item.id, { signed: item.signed, outcome });
      if (me.handed.size > 500) me.handed.delete(me.handed.keys().next().value);
      const what = { action: c?.action ?? null, session: c?.session ?? null, outcome: outcome.outcome, ...(outcome.reason ? { reason: outcome.reason } : {}) };
      noteAsked(key, what);
      log(`Overlook: ${key ? `${key.person} (${letters(key.id)})` : 'no one it knows'} asked ${c ? `for ${c.action}${c.session ? ` in ${c.session.slice(0, 8)}` : ''}` : 'for something'}: ${outcome.reason ?? outcome.outcome}`);
      owe(me, item.id, outcome);
    };
    const refuse = (reason) => settle({ outcome: 'refused', reason });
    if (no) return refuse(no);
    try { if (!use(c.nonce)) return refuse('replayed'); } catch (err) { return settle({ outcome: 'failed', error: `This machine could not note it down first, so it was not done: ${err.message}` }); }
    me.handed.set(item.id, { signed: item.signed, outcome: null });
    const lane = c.session ?? c.action;
    const mine = (me.turns.get(lane) ?? Promise.resolve()).then(async () => {
      // Unlinked, or that browser removed, while it waited its turn.
      if (linkOf()?.token !== me.link.token || !keyOf(key.id)) return refuse('unknown_key');
      try { settle({ outcome: 'done', result: resultOf(await act(c, key)) }); } catch (err) { settle({ outcome: 'failed', error: text(shown(err.message, 300), 300) }); }
    }).finally(() => { me.toldAt = 0; if (me.turns.get(lane) === mine) me.turns.delete(lane); });
    me.turns.set(lane, mine);
  }

  /** What is told of something done: never what a screen shows, but for the question a start stopped on, and at "state" only that there is one. */
  const resultOf = (r) => ({
    ...Object.fromEntries(['sent', 'queued', 'held'].filter((k) => r?.[k] != null).map((k) => [k, !!r[k]])),
    ...(typeof r?.session === 'string' ? { session: r.session } : {}),
    ...(!r?.asks ? {} : levelOf() === 'state' ? { asks: null } : {
      pane: r.pane, ...(r.tmux ? { tmux: text(r.tmux, 200) } : {}),
      asks: { text: text(r.asks.text, 4000) ?? '', choices: r.asks.choices.slice(0, 9).map((c) => ({ key: text(c.key, 4), label: text(c.label, 500) })) },
    }),
  });

  async function act({ action, session, args }, by) {
    const post = (parts, body = {}) => local.ask('POST', parts, { body });
    switch (action) {
      case 'ping': return {};
      case 'type': case 'command': case 'input': case 'stop': return post(['sessions', session, action], args);
      case 'keys': case 'choice': await post(['sessions', session, 'keys'], args); return {};
      // Its New session is Claude Code's, and says no other.
      case 'start': return started(await post(['sessions'], { ...args, provider: 'claude-code' }));
      case 'answer_start': return answered(args.pane, await post(['launches', args.pane, 'keys'], { choice: args.choice }));
      case 'board': await post(['board', 'settings'], args); return {};
      case 'fallback': await post(['fallback'], args); return {};
      case 'fallback_move': await post(['fallback', args.id], { move: args.move }); return {};
      case 'key.approve': trust({ ...args, id: args.key, how: `approved by ${by.person} (${letters(by.id)})` }); return {};
      default: throw new Error(`${action}: not done here`);
    }
  }
  const asking = new Map();   // pane -> the tmux session of a start that asked there
  /** A start, as it stands: up, on a question, or still coming. */
  function started(r) {
    if (r.asks) { asking.set(r.pane, r.tmux); return { pane: r.pane, tmux: r.tmux, asks: r.asks }; }
    return r.id ? { session: r.id } : {};
  }
  /** One answered: followed until it is up, asks again, or has ended. */
  async function answered(pane, r) {
    for (const end = Date.now() + ANSWERED_MS; r.state === 'starting' && Date.now() < end;) {
      await new Promise((ok) => setTimeout(ok, 500));
      r = await local.ask('GET', ['launches', pane]);
    }
    if (r.state === 'asking') return { pane, tmux: asking.get(pane), asks: { text: r.text, choices: r.choices } };
    if (r.state !== 'starting') asking.delete(pane);
    if (r.state === 'ended') throw new Error(r.why);
    return r.id ? { session: r.id } : {};
  }

  function job(me, j) {
    if (typeof j?.id !== 'string' || !/^job_[\w-]{1,400}$/.test(j.id) || j.kind !== 'find_deploy' || me.jobs.has(j.id)) return;
    me.jobs.add(j.id);
    places();
    // One at a time, whatever it hands over.
    me.git = (me.git ?? Promise.resolve()).then(() => findDeploy(j, tops)).then((deploy) => owe(me, j.id, { outcome: 'done', deploy }), () => owe(me, j.id, { outcome: 'failed' }));
  }

  /* --- the nudge -------------------------------------------------------------------- */

  /**
   * An empty word over Supabase Realtime that there is something to ask for.
   * It is only for speed: with no websocket here, or none that opens, work is
   * asked for as often all the same. Tried again at each ask.
   */
  function listen(me, n) {
    const at = n && `${n.url}|${n.channel}`;
    if (me.ws && me.ws.at === at) return;
    me.ws?.close();
    me.ws = null;
    if (!n || !globalThis.WebSocket) return;
    let ws;
    try {
      const u = new URL(`${n.url}/websocket`);
      if (u.protocol !== 'https:' && !(isLoopback(u.host) && me.link.origin.startsWith('http:'))) return;
      u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
      u.search = new URLSearchParams({ apikey: String(n.apikey), vsn: '1.0.0' });
      ws = new WebSocket(u);
    } catch { return; }
    const topic = `realtime:${n.channel}`;
    let ref = 0, heard = Date.now();
    const send = (m) => { if (ws.readyState === 1) ws.send(JSON.stringify({ ref: String(++ref), ...m })); };
    const beat = setInterval(() => { if (Date.now() - heard > 70_000) done(); else send({ topic: 'phoenix', event: 'heartbeat', payload: {} }); }, 25_000);
    beat.unref?.();
    const done = () => { clearInterval(beat); if (me.ws === self) me.ws = null; try { ws.close(); } catch { /* closed */ } };
    const self = { at, close: done };
    me.ws = self;
    ws.onopen = () => send({ topic, event: 'phx_join', join_ref: '1', payload: { config: { broadcast: { ack: false, self: false }, presence: { key: '', enabled: false }, private: false } } });
    ws.onclose = done;
    ws.onerror = done;
    ws.onmessage = ({ data }) => {
      heard = Date.now();
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (m?.topic !== topic || m.event !== 'broadcast' || m.payload?.event !== n.event) return;
      // At most one ask a second, however many come.
      me.due = Math.min(me.due, Math.max(Date.now(), me.workAt + 1000));
      if (!me.fails) wake();
    };
  }

  loop().catch((err) => log(`Overlook: ${err.stack}`));
  return { acting: () => !!on?.turns.size, stop() { stopped = true; leave(); wake(); } };
}
