import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { db } from './db.js';
import { discoverProfiles, HOME, tildify, REPO_DIR, registryEntry } from './paths.js';
import { accountLabel, listAccounts, currentAccount, profileAccount, accountResolver } from './accounts.js';
import { capacityFor } from './calibrate.js';
import { LIMIT_TYPES, currentWindow, burnRate, recentWindows, sumBetween } from './windows.js';
import { modelLabel } from './pricing.js';
import { billingPeriod, periodSpend } from './billing.js';
import { planPrice, paidOn } from './plans.js';
import { accountAggregates, rollup, sessionParts, QUARTER } from './aggregates.js';
import { machine, remoteMachines, listPeers, machineNameOf } from './replica.js';
import { failoverSettings, recentSwitches, spares, SPARE_PREFIX } from './failover.js';
import { getMeta } from './db.js';
import { boxState, boxView, sessionLeases } from './box.js';
import { mainContext, activeAgents, sessionRecaches, placeName } from './context.js';
import { readConfig as slackConfig, bridgeStatus } from './bridge.js';
import { machineView, startSampler, sampleNow } from './machine.js';
import { landingView, measureNow, startLanding } from './landing.js';
import { startLending, lendingView } from './lending.js';
import { startOutcomes } from './outcomes.js';
import { directorProfiles } from './director.js';
import { storageView, startSurveys, survey } from './storage.js';
import { cleanupState } from './cleanup.js';
import { agentState, agentSessionsForSampler } from './agents.js';
import { updateNote, updateSummary } from './update.js';

const UNATTRIBUTED = '__unattributed__';

/** Every limit Claude Code knows about, including ones only a refusal reveals. */
const EXTRA_LABELS = {
  seven_day_opus: 'Weekly Opus (7d)', seven_day_sonnet: 'Weekly Sonnet (7d)',
  seven_day_oauth_apps: 'Weekly apps (7d)', spend_limit: 'Spend limit',
};
export const limitLabel = (type) => LIMIT_TYPES[type]?.label ?? EXTRA_LABELS[type] ?? type;

/** The newest exact reading for an account's window that has not reset yet. */
function exactReading(accountUuid, type, now) {
  // Never one dated before its own window began: an idle session's fresh numbers, misdated.
  const span = LIMIT_TYPES[type]?.span ?? 0;
  // Either kind is dated after now - span or now - 30 minutes, so only those are read:
  // an account with nothing current had every reading it ever got scanned, on every push.
  return db().prepare(`SELECT ts, pct, resets_at FROM utilization
     WHERE account_uuid = ? AND limit_type = ? AND ts > ? AND (resets_at > ? OR (resets_at IS NULL AND ts > ?))
       AND (resets_at IS NULL OR ts >= resets_at - ?)
     ORDER BY ts DESC LIMIT 1`).get(accountUuid, type, now - Math.max(span, 30 * 60_000), now, now - 30 * 60_000, span) ?? null;
}

/**
 * Status of one limit window: how full it is, when it frees up, and - while it
 * is open and burning - roughly how long the headroom lasts.
 *
 * Where Claude Code has reported the window's exact utilization (through a
 * session's status line), that is the reading, and its reset time is the one
 * the server gave. Between reports it is carried forward with the calls made
 * since, at the rate the report itself implies - local spend per point. Only
 * with no report does the bar fall back to an estimated ceiling.
 */
function windowStatus(accountUuid, type, tier, now) {
  const w = currentWindow(accountUuid, type, now);
  const cap = capacityFor(accountUuid, type, tier);
  const rate = burnRate(accountUuid, type === 'five_hour' ? 30 : 180, now);
  const ex = exactReading(accountUuid, type, now);

  let percent, used = w.cost ?? 0, capacity = cap.capacity, confidence = cap.confidence;
  let start = w.start, end = w.end, active = w.active;
  if (ex) {
    end = ex.resets_at ?? end;
    start = end ? end - LIMIT_TYPES[type].span : start;
    const before = sumBetween(accountUuid, start ?? ex.ts, ex.ts).cost;
    const after = sumBetween(accountUuid, ex.ts, now).cost;
    const perPoint = ex.pct >= 3 && before > 0 ? before / ex.pct : capacity ? capacity / 100 : null;
    const since = perPoint ? after / perPoint : 0;
    percent = ex.pct + since;
    used = before + after;
    if (perPoint) capacity = perPoint * 100;
    // Exact as Claude Code read it; whatever the calls since have added is estimated.
    confidence = since >= 1 ? 'carried' : 'exact';
    active = true;
  } else {
    percent = capacity ? (used / capacity) * 100 : 0;
  }
  // A window whose time is up is empty again - the next request opens a new one -
  // however full it got.
  const lastPercent = active ? null : percent;
  if (!active) percent = 0;
  const percentRaw = percent;
  percent = Math.max(0, Math.min(100, percent));

  // A window that is already full has nothing left to project.
  let exhaustsAt = null;
  if (active && percent < 100 && rate.perHour > 0 && capacity) {
    const projected = now + ((((100 - percent) / 100) * capacity) / rate.perHour) * 3600e3;
    if (end && projected < end) exhaustsAt = projected;
  }

  return {
    type, label: limitLabel(type), active, start, end,
    resetsInMs: end ? Math.max(0, end - now) : null,
    used, capacity, confidence, samples: cap.samples,
    percent, percentRaw, lastPercent, events: w.events ?? 0,
    burnPerHour: rate.perHour, exhaustsAt, exactAt: ex?.ts ?? null,
  };
}

/**
 * The account to use right now: never one that is refused on any limit,
 * preferring one already signed into a profile here (usable immediately), then
 * one signed in on another synced machine, then the most headroom in its
 * tightest window. An idle window counts as empty - the next request opens a
 * fresh one.
 */
function recommend(rows, now) {
  const signedIn = new Map();
  const run = (p) => (p.isDefault ? 'claude' : `CLAUDE_CONFIG_DIR=${p.dir} claude`);
  for (const p of profileStates()) {
    if (p.accountUuid && !signedIn.has(p.accountUuid)) signedIn.set(p.accountUuid, { name: p.name, command: run(p), machine: null });
  }
  // An account in a spare here is one switch away: switch ~/.claude to it.
  for (const s of spares()) {
    if (s.accountUuid && !signedIn.has(s.accountUuid)) signedIn.set(s.accountUuid, { name: s.shown, command: `claude-tracker failover switch --to ${s.email}`, machine: null });
  }
  for (const m of remoteMachines(now)) {
    for (const p of m.profiles) {
      if (p.accountUuid && !signedIn.has(p.accountUuid)) signedIn.set(p.accountUuid, { name: p.name, command: run(p), machine: m.name });
    }
  }
  const rank = (x) => (x.profile ? (x.profile.machine ? 1 : 2) : 0);
  const scored = rows.filter((a) => a.available.now).map((a) => {
    const core = a.limits.filter((l) => LIMIT_TYPES[l.type]);
    const headroom = core.length ? Math.min(...core.map((l) => 100 - (l.active ? l.percent : 0))) : 100;
    return {
      a, headroom, profile: signedIn.get(a.accountUuid) ?? null,
      exact: core.every((l) => !l.active || l.confidence === 'exact'),
    };
  }).sort((x, y) => rank(y) - rank(x) || y.headroom - x.headroom);
  const best = scored[0];
  if (!best) return null;
  const p = best.profile;
  return {
    accountUuid: best.a.accountUuid, label: best.a.label, headroom: best.headroom, exact: best.exact,
    profile: p?.name ?? null,
    machine: p?.machine ?? null,
    command: p?.command ?? null,
    note: p ? null : 'not signed into any profile - /login with it first',
  };
}

/**
 * When an account can take a request again: now, unless a window is full -
 * refused by the API, or read or carried to 100% - and then when the last such
 * window resets. `sure` when that rests on a refusal or an exact reading
 * rather than an estimate.
 */
export function availability(limits) {
  const out = limits.filter((l) => l.blocked || (l.active && l.percent >= 100));
  if (!out.length) return { now: true, at: null, limit: null, sure: true };
  const last = out.reduce((a, b) => ((b.end ?? 0) > (a.end ?? 0) ? b : a));
  return {
    now: false, at: last.end ?? null, limit: last.type,
    sure: out.every((l) => l.blocked || l.confidence === 'exact'),
  };
}

/** Rate-limit rejections still in force right now, straight from the API's own word. */
function activeRejections(now) {
  return db().prepare(`
    SELECT limit_type, MAX(resets_at) AS resets_at, account_uuid
      FROM limit_events
     WHERE status = 'rejected' AND resets_at * 1000 > ?
     GROUP BY limit_type, account_uuid`).all(now);
}

export function overview(now = Date.now()) {
  const agg = accountAggregates(now);
  const accounts = listAccounts(agg);
  const cur = currentAccount();
  const rejections = activeRejections(now);

  const unattributed = agg.get(null) ?? { events: 0, cost: 0 };

  const rows = accounts.map((a) => {
    const tier = a.rate_limit_tier;
    const limits = Object.keys(LIMIT_TYPES).map((t) => {
      const st = windowStatus(a.account_uuid, t, tier, now);
      const rej = rejections.find((r) => r.limit_type === t && r.account_uuid === a.account_uuid);
      if (rej) {
        // The API said this window is closed - that outranks any estimate.
        st.blocked = true;
        st.end = rej.resets_at * 1000;
        st.resetsInMs = Math.max(0, st.end - now);
        st.percent = 100;
        st.exhaustsAt = null;
      }
      return st;
    });
    // Limits only a refusal reveals - weekly Opus and Sonnet caps and the like.
    for (const r of rejections.filter((x) => x.account_uuid === a.account_uuid && !LIMIT_TYPES[x.limit_type])) {
      limits.push({
        type: r.limit_type, label: limitLabel(r.limit_type), active: true, blocked: true,
        start: null, end: r.resets_at * 1000, resetsInMs: Math.max(0, r.resets_at * 1000 - now),
        used: null, capacity: null, confidence: 'measured', samples: 0, percent: 100, percentRaw: 100,
        events: 0, burnPerHour: 0, exhaustsAt: null, exactAt: null,
      });
    }
    // A gateway spend limit, when Claude Code reports one.
    const spend = exactReading(a.account_uuid, 'spend_limit', now);
    if (spend) {
      limits.push({
        type: 'spend_limit', label: limitLabel('spend_limit'), active: true, blocked: spend.pct >= 100,
        start: null, end: spend.resets_at, resetsInMs: spend.resets_at ? Math.max(0, spend.resets_at - now) : null,
        used: null, capacity: null, confidence: 'exact', samples: 0,
        percent: Math.min(100, spend.pct), percentRaw: spend.pct,
        events: 0, burnPerHour: 0, exhaustsAt: null, exactAt: spend.ts,
      });
    }
    const totals = agg.get(a.account_uuid) ?? { events: 0, cost: 0 };
    const available = availability(limits);

    // Only a monthly subscription has a cycle to project. A prepaid or org seat
    // records a start date too, but projecting monthly renewals from it is fiction.
    const projectable = !a.billing_type || a.billing_type === 'stripe_subscription';
    const period = projectable ? billingPeriod(a.subscription_at, 'month', now) : null;
    return {
      accountUuid: a.account_uuid,
      label: accountLabel(a),
      email: a.email,
      tier: tier,
      subscription: a.subscription_type,
      isCurrent: cur?.accountUuid === a.account_uuid,
      sessions: a.sessions,
      totalCost: totals.cost,
      totalEvents: totals.events,
      limits,
      available,
      billing: period ? { ...period, spend: periodSpend(a.account_uuid, period) } : null,
      plan: planPrice(a),
    };
  });

  // Sort by most-constrained first: that's what the user actually needs to see.
  rows.sort((a, b) => {
    const worst = (r) => Math.max(...r.limits.map((l) => l.percent));
    return worst(b) - worst(a);
  });

  return {
    now,
    accounts: rows,
    unattributed: { events: unattributed.events, cost: unattributed.cost },
    current: cur ? { accountUuid: cur.accountUuid, email: cur.email } : null,
    recommendation: recommend(rows, now),
    sync: syncSummary(now),
    failover: failoverSummary(now),
    slack: slackSummary(now),
  };
}

/** Sessions in Slack, for the dashboards: where, how that is going, and what fixes it if stuck. Null when not set up. */
function slackSummary(now) {
  const cfg = slackConfig();
  if (!cfg?.botToken) return null;
  const st = bridgeStatus() ?? {};
  return {
    state: cfg.disabled ? 'off' : st.state ?? 'starting',
    channel: cfg.owner ? cfg.channelName ?? 'its channel' : null,
    paused: !!cfg.paused,
    error: !cfg.disabled && st.state === 'error' ? st.error : null,
    pairCode: !cfg.owner && cfg.pair && now < cfg.pair.until ? cfg.pair.code : null,
  };
}

/**
 * Build the account filter for a query.
 *
 * node:sqlite rejects a named parameter the statement does not mention, so the
 * bindings have to be built alongside the clause rather than passed always.
 */
function accountFilter(accountUuid) {
  if (!accountUuid || accountUuid === 'all') return { key: 'all', clause: '', params: {} };
  // Filter on the call's own account: a session that switched mid-run then
  // shows up under each account for exactly the part it billed there.
  if (accountUuid === UNATTRIBUTED) return { key: UNATTRIBUTED, clause: 'AND e.account_uuid IS NULL', params: {} };
  return { key: accountUuid, clause: 'AND e.account_uuid = @acct', params: { acct: accountUuid } };
}

/** The same choice, of one call's account. */
const billedTo = (accountUuid) => (!accountUuid || accountUuid === 'all' ? () => true
  : accountUuid === UNATTRIBUTED ? (a) => a == null : (a) => a === accountUuid);

const localDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/**
 * Daily totals for the trailing `days`, split by model, and what the subscriptions
 * of the accounts shown cost that day (`paid`), to set beside it.
 */
export function history(days = 30, accountUuid = null) {
  const since = Date.now() - days * 86400000;
  // Quarter hours to (day, model), each day's models in the order SQL grouped them.
  const dayOf = new Map();
  const cells = new Map();
  for (const q of rollup(since, accountFilter(accountUuid))) {
    let day = dayOf.get(q.b);
    if (day === undefined) dayOf.set(q.b, (day = localDay(new Date(q.b * QUARTER))));
    const key = `${day}\0${q.model ?? ''}\0${q.model == null}`;
    const c = cells.get(key) ?? { day, model: q.model, events: 0, tokens: 0, cost: 0 };
    c.events += q.events;
    c.tokens += q.input + q.output + q.cache_write + q.cache_read;
    c.cost += q.cost;
    cells.set(key, c);
  }
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const rows = [...cells.values()].sort((a, b) => order(a.day, b.day)
    || (a.model == null ? (b.model == null ? 0 : -1) : b.model == null ? 1 : order(a.model, b.model)));

  const byDay = new Map();
  for (const r of rows) {
    if (!byDay.has(r.day)) byDay.set(r.day, { day: r.day, cost: 0, tokens: 0, events: 0, models: {} });
    const e = byDay.get(r.day);
    e.cost += r.cost; e.tokens += r.tokens; e.events += r.events;
    const name = modelLabel(r.model);
    e.models[name] = (e.models[name] ?? 0) + r.cost;
  }
  const accounts = db().prepare('SELECT * FROM accounts').all()
    .filter((a) => !accountUuid || accountUuid === 'all' || a.account_uuid === accountUuid);
  // Every day of the range, the quiet ones too: a subscription is paid for either way.
  const out = [];
  const day = new Date(since);
  day.setHours(0, 0, 0, 0);
  for (; day.getTime() <= Date.now(); day.setDate(day.getDate() + 1)) {
    const key = localDay(day);
    const e = byDay.get(key) ?? { day: key, cost: 0, tokens: 0, events: 0, models: {} };
    e.paid = paidOn(accounts, day.getTime());
    out.push(e);
  }
  return out;
}

/** Recent sessions with their cost and owning account. */
export function sessions(limit = 40, accountUuid = null) {
  const counts = billedTo(accountUuid);
  const rows = [];
  // Newest first, until enough have calls billed to the account asked about. Grouping
  // every call ever made to find the newest forty took two seconds.
  for (const s of db().prepare(`SELECT session_id, project, cwd, git_branch, first_ts, last_ts,
      account_uuid, account_source, version, config_dir FROM sessions ORDER BY last_ts DESC`).iterate()) {
    const parts = sessionParts(s.session_id);
    let cost = 0, events = 0, tokens = 0;
    for (const p of parts) if (counts(p.a)) { cost += p.c; events += p.n; tokens += p.t; }
    if (!events) continue;
    // A session that switched accounts billed each for part of it - list both.
    rows.push({ ...s, cost, events, tokens, accounts: parts.map((p) => ({ accountUuid: p.a, cost: p.c })), machine: machineNameOf(s.config_dir) });
    if (rows.length >= limit) break;
  }
  return rows;
}

/**
 * Claude Code processes running right now, on this machine and on every synced
 * machine still reporting, each with the account it is running as *at this
 * moment*. Another machine's sessions carry its name in `machine`.
 */
export function liveSessions(now = Date.now()) {
  const out = localSessions(now);
  const byUuid = new Map(db().prepare('SELECT * FROM accounts').all().map((a) => [a.account_uuid, a]));
  for (const m of remoteMachines(now)) {
    for (const s of m.running) {
      const acct = s.accountUuid ? byUuid.get(s.accountUuid) : null;
      // A tracker from before session detail sends none; its calls are synced
      // here, so what each of its sessions carries is worked out here instead.
      const detail = s.context === undefined
        ? sessionDetail([...new Set([s.transcriptId, s.sessionId, s.parkedJobId])].filter(Boolean), null, now)
        : null;
      out.push({ ...s, ...detail, account: acct ? accountLabel(acct) : s.account, machine: m.name });
    }
  }
  return out.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
}

/** When a session's transcript in `profile` was last written, if it is there. */
function transcriptWritten(profile, sessionId) {
  let slugs = [];
  try { slugs = fs.readdirSync(profile.projectsDir); } catch { return 0; }
  for (const slug of slugs) {
    try { return fs.statSync(path.join(profile.projectsDir, slug, `${sessionId}.jsonl`)).mtimeMs; } catch { /* not here */ }
  }
  return 0;
}

/**
 * Every live process in the profiles' running-session registries, once each.
 *
 * A copied profile carries a copy of the registry, naming processes that run
 * under the original. A process belongs to the profile whose entry it updated
 * last - or, if that cannot tell them apart, whose transcript it is writing.
 */
export function runningEntries() {
  const byPid = new Map();
  for (const profile of discoverProfiles()) {
    let names = [];
    try { names = fs.readdirSync(profile.sessionsDir); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      const s = registryEntry(path.join(profile.sessionsDir, n));
      if (!s?.sessionId) continue;
      // The registry keeps entries for exited processes; drop anything whose pid is gone.
      try { process.kill(s.pid, 0); } catch { continue; }
      const prev = byPid.get(s.pid);
      const e = { profile, s };
      if (!prev) { byPid.set(s.pid, e); continue; }
      const d = (s.updatedAt ?? 0) - (prev.s.updatedAt ?? 0)
        || transcriptWritten(profile, s.sessionId) - transcriptWritten(prev.profile, prev.s.sessionId);
      if (d > 0) byPid.set(s.pid, e);
    }
  }
  return byPid.values();
}

/**
 * Claude Code processes running on this machine, across every profile.
 *
 * A session's current account is decided by the same rules its calls are
 * billed by - the newest of its own records and its profile's latest login - so
 * a /login typed into one session shows on every session it moved.
 */
export function localSessions(now = Date.now()) {
  const d = db();
  const acctRows = d.prepare('SELECT * FROM accounts').all();
  const byUuid = new Map(acctRows.map((a) => [a.account_uuid, a]));

  // Prefix match written as a range so it can use the index - LIKE 'x%' can't
  // here, and forced a full scan of every call for every running session.
  const lastIdentity = d.prepare(`SELECT session_id sid, ts FROM identity_points
     WHERE session_id >= ? AND session_id < ? || '~' ORDER BY ts DESC LIMIT 1`);
  // A range over ids leaves the index no way to reach the newest calls, so every
  // call the session ever made was read, for each running session on every push.
  // The ids under a key are found first (one, nearly always), then each read exactly.
  const firstId = d.prepare(`SELECT session_id s FROM events WHERE session_id >= ? AND session_id < ? || '~' ORDER BY session_id LIMIT 1`);
  const nextId = d.prepare(`SELECT session_id s FROM events WHERE session_id > ? AND session_id < ? || '~' ORDER BY session_id LIMIT 1`);
  const idsUnder = (k) => {
    const out = [];
    for (let r = firstId.get(k, k); r; r = nextId.get(r.s, k)) out.push(r.s);
    return out;
  };
  const recentOf = d.prepare('SELECT COUNT(*) calls, COALESCE(SUM(cost_usd),0) cost FROM events WHERE session_id = ? AND ts >= ?');
  const lastOf = d.prepare('SELECT MAX(ts) last FROM events WHERE session_id = ?');
  const lastCall = { get: (k) => {
    let best = { sid: null, last: null };
    for (const s of idsUnder(k)) {
      const last = lastOf.get(s).last;
      if (last != null && (best.last == null || last > best.last)) best = { sid: s, last };
    }
    return best;
  } };
  const recent = { get: (k, since) => {
    let calls = 0, cost = 0;
    for (const s of idsUnder(k)) { const r = recentOf.get(s, since); calls += r.calls; cost += r.cost; }
    return { calls, cost };
  } };
  const who = accountResolver();

  const entries = [...runningEntries()];
  const box = boxPanel(now, entries);
  const out = [];
  const signedInTo = new Map();
  for (const { profile, s } of entries) {
    if (!signedInTo.has(profile.dir)) signedInTo.set(profile.dir, profileAccount(profile));
    const signedIn = signedInTo.get(profile.dir);
    // A parked job writes its transcript under its job id, not the host session's.
    const keys = [s.sessionId, s.parkedJobId].filter(Boolean);
    // The transcript's own id: whichever key has the newest record or call.
    let sid = null, seen = -Infinity;
    for (const k of keys) {
      for (const r of [lastIdentity.get(k, k), lastCall.get(k)]) {
        const ts = r?.ts ?? r?.last;
        if (r?.sid && ts > seen) { sid = r.sid; seen = ts; }
      }
    }
    let acct = null, source = null;
    if (sid) {
      const [uuid, src] = who(sid, profile.dir, now);
      if (uuid) { acct = byUuid.get(uuid) ?? { account_uuid: uuid }; source = src; }
    }
    if (!acct && signedIn) { acct = byUuid.get(signedIn.accountUuid); source = 'profile'; }

    let calls = 0, cost = 0, last = null;
    for (const k of keys) {
      const r = recent.get(k, now - 5 * 60_000);
      calls += r.calls; cost += r.cost;
      const lc = lastCall.get(k).last;
      if (lc && (!last || lc > last)) last = lc;
    }

    const ids = [...new Set([sid, ...keys])].filter(Boolean);
    out.push({
      sessionId: s.sessionId, pid: s.pid, cwd: s.cwd, name: s.name,
      status: s.status, kind: s.kind, background: !!s.parkedJobId,
      startedAt: s.startedAt, updatedAt: s.updatedAt,
      lastCallAt: last,
      lastActivityAt: Math.max(s.updatedAt ?? 0, last ?? 0) || null,
      profile: profile.name,
      profileDir: profile.dir,
      transcriptId: sid,
      accountUuid: acct?.account_uuid ?? null,
      account: acct ? accountLabel(acct) : null,
      accountSource: source,
      recent: { calls, cost, perHour: cost * 12 },
      ...sessionDetail(ids, sid ?? s.sessionId, now),
      leases: sessionLeases(box, ids),
      machine: null,
    });
  }
  return out.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
}

/**
 * What a running session carries into each turn, which of its subagents are at
 * work, and how often its cache lapsed in the last hour. The context is read
 * fresh; the rest changes slowly and is re-read every few seconds at most.
 */
const detailMemo = new Map();
function sessionDetail(ids, transcriptId, now) {
  const key = ids.join('|');
  let slow = detailMemo.get(key);
  if (!slow || now - slow.at > 5000) {
    slow = { at: now, agents: activeAgents(transcriptId, now), recache: sessionRecaches(ids, now - 3600e3) };
    detailMemo.set(key, slow);
    if (detailMemo.size > 200) detailMemo.delete(detailMemo.keys().next().value);
  }
  return { context: mainContext(ids), agents: slow.agents, recache: slow.recache };
}

/**
 * Which tracker this is: its commit, and when that commit was made. Read once,
 * when first asked - the service asks as it starts - so it names the code that
 * is running, not whatever was pulled since. Null outside a git checkout.
 */
let built;
export function build() {
  if (built !== undefined) return built;
  built = null;
  try {
    const [id, at] = execFileSync('git', ['-C', REPO_DIR, 'log', '-1', '--format=%h %ct'],
      { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(' ');
    if (id && Number(at)) built = { id, at: Number(at) * 1000 };
  } catch { /* not a git checkout */ }
  return built;
}

/**
 * How another machine's tracker compares with this one, by when each one's
 * code was committed: 'older', 'newer', or null when the same or unknown. One
 * that reports but sends no build predates builds, and so is older.
 */
export function versionOf(peer) {
  const mine = build();
  if (peer === undefined || !mine) return null;
  if (!peer) return 'older';
  if (!peer.id || !peer.at || peer.id === mine.id) return null;
  return peer.at < mine.at ? 'older' : peer.at > mine.at ? 'newer' : null;
}

/** What to say of the versions here and on the machines synced with: which is behind, and whether it updates itself. */
export function versionNotes(remote = remoteMachines()) {
  const theirs = remote.map((m) => ({ name: m.name, version: versionOf(m.build), update: m.update }));
  return [updateNote(null, theirs.some((m) => m.version === 'newer') ? 'older' : null, updateSummary()),
    ...theirs.map((m) => updateNote(m.name, m.version, m.update))].filter(Boolean);
}

/**
 * The shared GPU and CPU pool on this machine, every job named by the running
 * session it belongs to. Null where neither exists.
 */
export function boxPanel(now = Date.now(), entries = null) {
  const names = new Map();
  for (const { s } of entries ?? runningEntries()) {
    for (const id of [s.sessionId, s.parkedJobId]) if (id && s.name) names.set(id, s.name);
  }
  return boxView(boxState(now), (id) => names.get(id) ?? null, placeName);
}

/** Running sessions - Claude's and other agents' - as the machine sampler and the storage survey want them. */
function runningSessions() {
  // Where each last worked, as its transcript said with its latest call: a session started in
  // ~/Projects that went on into one repository is that repository's.
  const latest = db().prepare('SELECT cwd FROM sessions WHERE session_id IN (?, ?) AND cwd IS NOT NULL ORDER BY last_ts DESC LIMIT 1');
  const claude = [...runningEntries()].map(({ s }) => ({ sessionId: s.sessionId, parkedJobId: s.parkedJobId ?? null, pid: s.pid,
    cwd: s.cwd, workDir: latest.get(s.sessionId, s.parkedJobId ?? s.sessionId)?.cwd ?? null,
    name: s.name ?? null, status: s.status ?? null }));
  // Other agents' sessions too, so their processes count as theirs rather than as leftovers.
  let agents = [];
  try { agents = agentSessionsForSampler(); } catch { /* none to add */ }
  return [...claude, ...agents];
}

/** A session's name from any id it goes by, among the running ones. */
function sessionNamer() {
  const names = new Map();
  for (const s of runningSessions()) for (const id of [s.sessionId, s.parkedJobId]) if (id && s.name) names.set(id, s.name);
  return (id) => names.get(id) ?? null;
}

/** Sample what uses this machine every few seconds, and survey its disks a few times a day. */
export function startMachineWatch({ surveys = true } = {}) {
  startSampler(runningSessions);
  if (surveys) startSurveys(storageContext);
  if (surveys) startLanding(() => storageContext().recentDirs);
  startLending(() => storageContext().recentDirs);
  if (surveys) startOutcomes({ dirs: workedIn, directorProfiles });
}

/** Every folder a session of any agent ran in this month. */
export const workedIn = () => [...storageContext().recentDirs, ...agentDirs()];
const agentDirs = () => db().prepare('SELECT DISTINCT cwd FROM agent_sessions WHERE last_ts >= ? AND cwd IS NOT NULL').all(Date.now() - 30 * 86400e3).map((r) => r.cwd);

/** What the storage survey needs: the running sessions, and every folder a session ran in this month. */
function storageContext() {
  const since = Date.now() - 30 * 86400e3;
  const recentDirs = db().prepare('SELECT DISTINCT cwd FROM sessions WHERE last_ts >= ? AND cwd IS NOT NULL').all(since).map((r) => r.cwd);
  return { sessions: runningSessions(), recentDirs };
}

/** This machine's cores, memory and GPU by project, session and job; null off Linux. */
export function machinePanel() {
  const v = machineView({ step: 60e3, nameOf: sessionNamer(), placeName });
  return v && { ...v, lending: lendingView() };
}

/** The same, for a one-off look when no sampler is running (the CLI). */
export async function machineOnce() {
  await sampleNow(runningSessions);
  return machinePanel();
}

/** How long commits take to land in each repository, and how long heavy's jobs queue; null before the first look. */
export const landingPanel = () => landingView();

/** The same, measured now (the CLI). */
export const landingOnce = () => measureNow(storageContext().recentDirs);

/** Who fills the disks and who leaves things behind, from the last survey. */
// The disks as last surveyed, with the cleanups run from the dashboard since.
export const storagePanel = () => {
  const v = storageView();
  if (!v?.at) return v;
  const c = cleanupState();
  return { ...v, cleanups: c.jobs, rev: c.rev };
};

/** Survey the disks now (the dashboard's Rescan, the CLI); resolves when it is done. */
export const surveyNow = () => survey(storageContext);

/** Every machine's GPU and CPU pool: this one's, then each synced machine's as it last reported. */
export function boxes(now = Date.now()) {
  const out = [];
  const here = boxPanel(now);
  if (here) out.push({ machine: null, ...here });
  for (const m of remoteMachines(now)) if (m.box) out.push({ machine: m.name, ...m.box });
  return out;
}

/** Each profile on this machine and who is signed into it, as other machines are told. */
export function profileStates() {
  // Spares only hold a sign-in for failing over to; nothing is meant to run in one.
  return discoverProfiles().filter((p) => !p.dir.includes(SPARE_PREFIX)).map((p) => {
    const a = profileAccount(p);
    return { name: p.name, dir: tildify(p.dir), isDefault: p.isDefault, accountUuid: a?.accountUuid ?? null, email: a?.email ?? null };
  });
}

/** What this machine tells the machines it syncs with. */
export function localState() {
  const f = failoverSummary();
  return {
    running: localSessions(), otherAgents: agentState(), profiles: profileStates(), box: boxPanel(), build: build(), update: updateSummary(),
    failover: {
      mode: f.mode, at: f.at, best: f.plan?.best ? { label: f.plan.best.label, room: f.plan.best.room } : null,
      entries: (f.plan?.entries ?? []).map((e) => ({
        profile: e.profile, label: e.label, level: e.level, at: e.at, due: e.due, out: e.out, sessions: e.sessions,
        target: e.target && { label: e.target.label, room: e.target.room, shown: e.target.shown },
        then: (e.then ?? []).map((t) => ({ label: t.label, room: t.room })),
      })),
      notices: (f.plan?.notices ?? []).map((n) => ({ level: n.level, text: n.text, fix: n.fix })),
      switches: f.switches.map((m) => ({ ts: m.ts, profile: m.profile, from: m.from, to: m.to, status: m.status, error: m.error })),
    },
  };
}

/**
 * Failing over, for the dashboards: this machine's settings, the plan the
 * service last worked out, its switches today, and every other machine's plan
 * and switches as they last reported them.
 */
function failoverSummary(now = Date.now()) {
  let cached = null;
  try { cached = JSON.parse(getMeta('failover_plan') ?? 'null'); } catch { /* none yet */ }
  const names = new Map(db().prepare('SELECT account_uuid, email, label FROM accounts').all().map((a) => [a.account_uuid, a.label ?? a.email]));
  const switches = recentSwitches(now - 24 * 3600e3).map((m) => ({
    ts: m.ts, profile: tildify(m.profile), from: names.get(m.from_account) ?? m.from_account,
    to: names.get(m.to_account) ?? m.to_account, status: m.status, error: m.error,
  }));
  const remote = remoteMachines(now).filter((m) => m.failover).map((m) => ({ machine: m.name, ...m.failover }));
  return { ...failoverSettings(), plan: cached, switches, remote, recent: recentAll(switches, remote) };
}

/**
 * Every machine's switches, newest first, each with its machine (null: this
 * one). A switch that failed the same way again and again is one row, with how
 * many times.
 */
function recentAll(switches, remote) {
  const all = [...switches.map((m) => ({ ...m, machine: null })), ...remote.flatMap((r) => (r.switches ?? []).map((m) => ({ ...m, machine: r.machine })))]
    .sort((x, y) => y.ts - x.ts);
  const rows = new Map();
  for (const m of all) {
    const key = m.status === 'switched' ? `${m.machine}|${m.ts}` : [m.machine, m.profile, m.from, m.to, m.error].join('|');
    const row = rows.get(key);
    if (row) row.times++; else rows.set(key, { ...m, times: 1 });
  }
  return [...rows.values()];
}

/**
 * This machine's name, the machines it syncs with, how reaching them is going,
 * and who is signed into each one's main profile (machine null: this one).
 */
function syncSummary(now) {
  const peers = listPeers().map((p) => ({ target: p.target, status: p.status, error: p.error, at: p.status_at }));
  const remote = remoteMachines(now);
  const machines = remote.map(({ id, name, online, lastSeen, drives, build: b }) => ({ id, name, online, lastSeen, drives, version: versionOf(b) }));
  const notes = versionNotes(remote);
  const signedIn = [];
  const main = profileStates().find((p) => p.isDefault);
  if (main?.accountUuid) signedIn.push({ machine: null, accountUuid: main.accountUuid });
  for (const m of remote) {
    const p = m.profiles.find((x) => x.isDefault);
    if (p?.accountUuid) signedIn.push({ machine: m.name, accountUuid: p.accountUuid });
  }
  return { name: machine().name, machines, peers, signedIn, notes };
}

/**
 * Where each account is in use: signed into a machine's main profile, or
 * billing a session running there. Account -> machine names, null for this
 * machine and listed first. Takes the running sessions the caller already
 * has, rather than reading them all again.
 */
export function inUse(ov, live) {
  const out = new Map();
  const add = (acct, m) => {
    if (!acct) return;
    const list = out.get(acct) ?? [];
    if (!list.includes(m)) list.push(m);
    out.set(acct, list);
  };
  for (const p of ov.sync?.signedIn ?? []) add(p.accountUuid, p.machine);
  for (const s of live) add(s.accountUuid, s.machine ?? null);
  for (const list of out.values()) list.sort((a, b) => (a === null ? -1 : b === null ? 1 : a.localeCompare(b)));
  return out;
}

/** Per-model totals over the trailing `days`. */
export function modelBreakdown(days = 30, accountUuid = null) {
  const since = Date.now() - days * 86400000;
  const by = new Map();
  for (const q of rollup(since, accountFilter(accountUuid))) {
    const m = by.get(q.model) ?? { model: q.model, events: 0, cost: 0, input: 0, output: 0, thinking: 0, cache_write: 0, cache_read: 0 };
    m.events += q.events; m.cost += q.cost; m.input += q.input; m.output += q.output;
    m.thinking += q.thinking; m.cache_write += q.cache_write; m.cache_read += q.cache_read;
    by.set(q.model, m);
  }
  return [...by.values()].sort((a, b) => b.cost - a.cost).map((r) => ({ ...r, label: modelLabel(r.model) }));
}

/** Window-by-window history, for the "how full does it usually get" chart. */
export function windowHistory(accountUuid, type = 'five_hour', count = 14) {
  const tierRow = db().prepare('SELECT rate_limit_tier FROM accounts WHERE account_uuid = ?').get(accountUuid);
  const cap = capacityFor(accountUuid, type, tierRow?.rate_limit_tier);
  return recentWindows(accountUuid, type, count).map((w) => ({
    start: w.start, end: w.end, cost: w.cost, events: w.events,
    percent: cap.capacity ? Math.min(100, (w.cost / cap.capacity) * 100) : 0,
  }));
}

export { UNATTRIBUTED };
