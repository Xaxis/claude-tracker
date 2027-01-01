import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Point the tracker at a scratch database before anything imports it.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-tracker-test-'));
process.env.CLAUDE_TRACKER_DIR = TMP;
process.env.NO_COLOR = '1';

const { db, closeDb } = await import('../src/db.js');
const { costOf, modelInfo, modelLabel, repriceSql } = await import('../src/pricing.js');
const { buildWindows, currentWindow, resetWindowCache, FIVE_HOUR, SEVEN_DAY } = await import('../src/windows.js');
const { invalidateAggregates } = await import('../src/aggregates.js');
const { calibrateAll, capacityFor } = await import('../src/calibrate.js');
const { attributeSessions, attributeEvents, attributeHistory, settledUnderTheseRules } = await import('../src/accounts.js');

process.on('exit', () => {
  try { closeDb(); fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

const HOUR = 3600_000;
const MIN = 60_000;

function reset() {
  const d = db();
  for (const t of ['events', 'sessions', 'accounts', 'limit_events', 'calibration', 'account_observations', 'files', 'identity_points', 'utilization', 'notifications']) {
    d.exec(`DELETE FROM ${t}`);
  }
  // A fresh index: nothing kept from the last test's calls.
  invalidateAggregates();
  resetWindowCache();
}

let seq = 0;
function addEvent(sessionId, ts, cost) {
  // Calls carry their own account; in these fixtures it is the session's.
  const acct = db().prepare('SELECT account_uuid a FROM sessions WHERE session_id = ?').get(sessionId)?.a ?? null;
  db().prepare(`INSERT INTO events (call_id, ts, session_id, model, cost_usd, account_uuid) VALUES (?,?,?,?,?,?)`)
    .run(`e${seq++}`, ts, sessionId, 'claude-opus-5', cost, acct);
}
function addSession(sessionId, firstTs, account, source = 'bridge') {
  db().prepare(`INSERT INTO sessions (session_id, first_ts, last_ts, account_uuid, account_source)
                VALUES (?,?,?,?,?)`).run(sessionId, firstTs, firstTs, account, source);
}
function addAccount(uuid, tier = null) {
  db().prepare('INSERT INTO accounts (account_uuid, rate_limit_tier) VALUES (?,?)').run(uuid, tier);
}
function addRejection(account, type, atTs, resetsAtSec, session = 's1') {
  db().prepare(`INSERT INTO limit_events (ts, session_id, account_uuid, limit_type, resets_at, status)
                VALUES (?,?,?,?,?, 'rejected')`).run(atTs, session, account, type, resetsAtSec);
}

/* ------------------------------------------------------------------ pricing */

test('pricing uses the right per-model rates', () => {
  // 1M input on Opus 5 is $5; 1M output is $25.
  assert.equal(costOf('claude-opus-5', { input: 1_000_000 }), 5);
  assert.equal(costOf('claude-opus-5', { output: 1_000_000 }), 25);
  // Cache: 5m write is 1.25x input, 1h write is 2x, read is 0.1x.
  assert.equal(costOf('claude-opus-5', { cacheWrite5m: 1_000_000 }), 6.25);
  assert.equal(costOf('claude-opus-5', { cacheWrite1h: 1_000_000 }), 10);
  assert.equal(costOf('claude-opus-5', { cacheRead: 1_000_000 }), 0.5);
  // Sonnet 5 and Haiku 4.5 are cheaper tiers.
  assert.equal(costOf('claude-sonnet-5', { input: 1_000_000 }), 2);
  assert.equal(costOf('claude-haiku-4-5-20251001', { output: 1_000_000 }), 5);
});

test('each point release is priced and named as itself, not as its family', () => {
  // Opus 5.5 is cheaper than Opus 5, and its cache reads are priced on their own.
  assert.equal(costOf('claude-opus-5-5', { input: 1_000_000 }), 4);
  assert.equal(costOf('claude-opus-5-5', { output: 1_000_000 }), 20);
  assert.equal(costOf('claude-opus-5-5', { cacheRead: 1_000_000 }), 0.2);
  assert.equal(costOf('claude-sonnet-5-5', { cacheRead: 1_000_000 }), 0.1);
  assert.equal(costOf('claude-fable-5-2', { output: 1_000_000 }), 40);
  assert.deepEqual(['claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-haiku-4-5-20251001']
    .map(modelLabel), ['Opus 5.5', 'Opus 5', 'Sonnet 5.5', 'Haiku 5.5', 'Fable 5.2', 'Haiku 4.5']);
  assert.equal(modelLabel('claude-opus-5-7'), 'Opus 5.7', 'a release the table does not list yet still shows as itself');
  assert.equal(modelLabel('claude-3-7-sonnet-20250219'), 'Sonnet 3.7');
});

test('Haiku 5.5 costs five times as much once a prompt passes 100K tokens', () => {
  assert.equal(costOf('claude-haiku-5-5', { input: 100_000, output: 1_000_000 }), 0.01 + 0.5);
  assert.equal(costOf('claude-haiku-5-5', { input: 50_000, cacheRead: 60_000, output: 1_000_000 }), (50_000 * 0.5 + 60_000 * 0.05) / 1e6 + 2.5,
    'cached tokens count toward the prompt');
});

test('stored calls are repriced in SQL exactly as costOf prices a new one', () => {
  const d = db();
  const row = (model, i, o, w5, w1, r) => ({ model, input_tokens: i, output_tokens: o, cache_write_5m: w5, cache_write_1h: w1, cache_read: r });
  const rows = [row('claude-opus-5-5[1m]', 1234, 5678, 910, 1112, 131415), { ...row('claude-opus-5-5', 10, 20, 0, 0, 30), speed: 'fast', web_search: 2 }, row('claude-haiku-5-5', 20_000, 300, 0, 0, 90_000),
    row('claude-haiku-5-5', 20_000, 300, 0, 0, 70_000), row('claude-fable-5-1', 1, 2, 3, 4, 5), row(null, 10, 10, 0, 0, 0)];
  for (const r of rows) {
    const sql = d.prepare(`SELECT ${repriceSql(r.model)} AS c FROM (SELECT ? input_tokens, ? output_tokens, ? cache_write_5m, ? cache_write_1h, ? cache_read, ? speed, ? web_search)`)
      .get(r.input_tokens, r.output_tokens, r.cache_write_5m, r.cache_write_1h, r.cache_read, r.speed ?? null, r.web_search ?? 0).c;
    const js = costOf(r.model, { input: r.input_tokens, output: r.output_tokens, cacheWrite5m: r.cache_write_5m, cacheWrite1h: r.cache_write_1h, cacheRead: r.cache_read, speed: r.speed, webSearch: r.web_search });
    assert.ok(Math.abs(sql - js) < 1e-12, `${r.model}: ${sql} vs ${js}`);
  }
});

test('a plan costs its list price until the owner says otherwise, spread over the days it was paid for', async () => {
  const { planPrice, setPlanPrice, paidOn, perDay, resetPlans } = await import('../src/plans.js');
  resetPlans();
  const max = { account_uuid: 'acct-max', rate_limit_tier: 'default_claude_max_20x', subscription_at: '2026-10-26T09:00:00Z', last_seen: Date.UTC(2026, 10, 13) };
  const org = { account_uuid: 'acct-org', rate_limit_tier: 'default_raven', subscription_at: '2024-12-21T22:00:00Z', last_seen: Date.UTC(2026, 10, 13) };
  assert.deepEqual(planPrice(max), { usd: 200, plan: 'Max 20x', source: 'list' });
  assert.deepEqual(planPrice(org), { usd: null, plan: null, source: null }, 'an organization seat has no list price');
  const day = (y, m, d) => new Date(y, m - 1, d).getTime();
  assert.equal(paidOn([max, org], day(2026, 10, 25)), 0, 'nothing before the subscription began');
  assert.ok(Math.abs(paidOn([max, org], day(2026, 11, 1)) - 200 * 12 / 365.25) < 1e-9);
  assert.equal(paidOn([max], day(2027, 1, 1)), 0, 'nor long after the tracker last saw it');
  setPlanPrice('acct-org', 150);
  setPlanPrice('acct-max', 0);
  assert.deepEqual(planPrice(org), { usd: 150, plan: null, source: 'owner' });
  assert.equal(planPrice(max).usd, 0, 'a seat someone else pays for is free to the owner');
  assert.ok(Math.abs(paidOn([max, org], day(2026, 11, 1)) - perDay(150)) < 1e-9);
  setPlanPrice('acct-max', null);
  assert.equal(planPrice(max).source, 'list', 'clearing it goes back to the list price');
  assert.throws(() => setPlanPrice('acct-max', -5), /0 or more/);
  assert.throws(() => setPlanPrice('../x', 5), /not an account/);
  setPlanPrice('acct-org', null);
});

test('context-window suffixes do not change the rate', () => {
  assert.equal(costOf('claude-opus-5[1m]', { input: 1_000_000 }), costOf('claude-opus-5', { input: 1_000_000 }));
  assert.equal(modelLabel('claude-opus-5[1m]'), 'Opus 5');
});

test('an unknown model still produces a finite cost', () => {
  const info = modelInfo('claude-something-new');
  assert.equal(info.known, false);
  assert.ok(Number.isFinite(costOf('claude-something-new', { input: 1000, output: 1000 })));
});

/* ------------------------------------------------------------------ windows */

test('a window opens on the 10-minute boundary at or before first use', () => {
  const t = Date.UTC(2026, 8, 10, 12, 26, 30);   // 12:26:30
  const [w] = buildWindows([{ ts: t, cost: 1 }], 'five_hour');
  assert.equal(new Date(w.start).getUTCMinutes(), 20);
  assert.equal(new Date(w.start).getUTCSeconds(), 0);
  assert.equal(w.end - w.start, FIVE_HOUR);
});

test('usage inside a window stays in it; usage after it opens a new one', () => {
  const t0 = Date.UTC(2026, 8, 10, 12, 0, 0);
  const windows = buildWindows([
    { ts: t0, cost: 1 },
    { ts: t0 + 4 * HOUR, cost: 2 },          // still inside the 5h window
    { ts: t0 + 6 * HOUR, cost: 4 },          // after it lapsed -> new window
  ], 'five_hour');
  assert.equal(windows.length, 2);
  assert.equal(windows[0].cost, 3);
  assert.equal(windows[1].cost, 4);
});

test('an idle gap does not create empty windows', () => {
  const t0 = Date.UTC(2026, 8, 1, 0, 0, 0);
  const windows = buildWindows([
    { ts: t0, cost: 1 },
    { ts: t0 + 80 * HOUR, cost: 1 },         // days later
  ], 'five_hour');
  assert.equal(windows.length, 2);
});

test('the seven-day window spans seven days', () => {
  const t0 = Date.UTC(2026, 8, 1, 0, 0, 0);
  const [w] = buildWindows([{ ts: t0, cost: 1 }], 'seven_day');
  assert.equal(w.end - w.start, SEVEN_DAY);
});

test('a reported reset time overrides the reconstructed window', () => {
  reset();
  const now = Date.now();
  // Reset times arrive as whole seconds, so align the fixture to a second.
  const resetsAt = Math.floor((now + 2 * HOUR) / 1000) * 1000;
  addAccount('acct-a');
  addSession('s1', now - 10 * HOUR, 'acct-a');
  addRejection('acct-a', 'five_hour', now - HOUR, Math.floor(resetsAt / 1000));
  // Usage both inside and before the authoritative window.
  addEvent('s1', resetsAt - FIVE_HOUR - HOUR, 99);   // before the window: excluded
  addEvent('s1', resetsAt - FIVE_HOUR + MIN, 7);     // inside: counted
  addEvent('s1', now - MIN, 3);                      // inside: counted

  const w = currentWindow('acct-a', 'five_hour', now);
  assert.equal(w.authoritative, true);
  assert.equal(w.end, resetsAt);
  assert.equal(w.cost, 10, 'only usage inside the reported window counts');
});

/* -------------------------------------------------------------- calibration */

test('capacity is measured from usage up to the refusal, not the whole window', () => {
  reset();
  const resetsAt = Date.UTC(2026, 8, 5, 15, 0, 0);
  const start = resetsAt - FIVE_HOUR;
  const rejectedAt = resetsAt - HOUR;        // refused an hour before reset
  addAccount('acct-a');
  addAccount('acct-b');
  addSession('sa', start, 'acct-a');
  addSession('sb', start, 'acct-b');

  addEvent('sa', start + MIN, 40);           // counts toward acct-a's ceiling
  addEvent('sa', rejectedAt - MIN, 20);      // counts
  // After the refusal the user switched to acct-b; that must not inflate acct-a.
  addEvent('sb', rejectedAt + MIN, 500);

  addRejection('acct-a', 'five_hour', rejectedAt, Math.floor(resetsAt / 1000), 'sa');
  calibrateAll();

  const cap = capacityFor('acct-a', 'five_hour');
  assert.equal(cap.capacity, 60, 'capacity is the pre-refusal total only');
  assert.equal(cap.confidence, 'partial', 'one sample is only partial confidence');
});

test('a ceiling measured from old calls is kept, and measured again once one of them changes', async () => {
  reset();
  const { accountAggregates } = await import('../src/aggregates.js');
  const resetsAt = Date.UTC(2026, 8, 5, 15, 0, 0);
  const start = resetsAt - FIVE_HOUR;
  addAccount('acct-a');
  addAccount('acct-r');
  addSession('sa', start, 'acct-a');
  addSession('sr', start, 'acct-r');
  addEvent('sa', start + MIN, 40);
  addEvent('sa', resetsAt - 2 * HOUR, 20);
  addRejection('acct-a', 'five_hour', resetsAt - HOUR, Math.floor(resetsAt / 1000), 'sa');
  addEvent('sr', start + MIN, 30);             // half full, as a status line read it
  db().prepare(`INSERT INTO utilization (ts, session_id, account_uuid, limit_type, pct, resets_at)
    VALUES (?, 'sr', 'acct-r', 'five_hour', 50, ?)`).run(start + 2 * MIN, resetsAt);
  accountAggregates(Date.now());                // every one of those calls is behind the line now

  for (let i = 0; i < 2; i++) {
    calibrateAll();
    assert.equal(capacityFor('acct-a', 'five_hour').capacity, 60);
    assert.equal(capacityFor('acct-r', 'five_hour').capacity, 60);
  }
  // A call found late, as another machine's arrive: the line is drawn again, and both are re-measured.
  addEvent('sa', resetsAt - 3 * HOUR, 10);
  addEvent('sr', start + MIN + 1, 6);
  invalidateAggregates();
  accountAggregates(Date.now());
  calibrateAll();
  assert.equal(capacityFor('acct-a', 'five_hour').capacity, 70);
  assert.equal(capacityFor('acct-r', 'five_hour').capacity, 72);
});

test('an account with no rejection inherits a measured ceiling, not a constant', () => {
  reset();
  const resetsAt = Date.UTC(2026, 8, 5, 15, 0, 0);
  const start = resetsAt - FIVE_HOUR;
  addAccount('measured-1', 'tier-x');
  addAccount('never-limited', 'tier-x');
  addSession('sm', start, 'measured-1');
  addEvent('sm', start + MIN, 123);
  addRejection('measured-1', 'five_hour', resetsAt - MIN, Math.floor(resetsAt / 1000), 'sm');

  calibrateAll();
  const cap = capacityFor('never-limited', 'five_hour');
  assert.equal(cap.capacity, 123);
  assert.equal(cap.confidence, 'tier');
});

/* ------------------------------------------------------------- attribution */

test('a session between two agreeing anchors is inferred', () => {
  reset();
  const t0 = Date.UTC(2026, 8, 1, 0, 0, 0);
  addAccount('acct-a');
  addSession('anchor-1', t0, 'acct-a', 'bridge');
  addSession('anchor-2', t0 + 10 * HOUR, 'acct-a', 'bridge');
  addSession('unknown', t0 + 5 * HOUR, null, null);

  attributeSessions();
  const row = db().prepare('SELECT account_uuid, account_source FROM sessions WHERE session_id = ?').get('unknown');
  assert.equal(row.account_uuid, 'acct-a');
  assert.equal(row.account_source, 'inferred');
});

test('anchors that disagree leave the session unattributed rather than guessing', () => {
  reset();
  const t0 = Date.UTC(2026, 8, 1, 0, 0, 0);
  addAccount('acct-a');
  addAccount('acct-b');
  addSession('anchor-a', t0, 'acct-a', 'bridge');
  addSession('anchor-b', t0 + 10 * HOUR, 'acct-b', 'bridge');
  addSession('unknown', t0 + 5 * HOUR, null, null);

  attributeSessions();
  const row = db().prepare('SELECT account_uuid FROM sessions WHERE session_id = ?').get('unknown');
  assert.equal(row.account_uuid, null);
});

test('usage is never attributed to an account that was rate limited at the time', () => {
  reset();
  const t0 = Date.UTC(2026, 8, 1, 0, 0, 0);
  const blockedFrom = t0 + 2 * HOUR;
  const blockedUntil = t0 + 9 * HOUR;
  addAccount('acct-a');
  addAccount('acct-b');
  // Both surrounding anchors say acct-a, but acct-a was refused service then.
  addSession('anchor-1', t0, 'acct-a', 'bridge');
  addSession('anchor-2', t0 + 10 * HOUR, 'acct-a', 'bridge');
  addSession('anchor-b', t0 + 20 * HOUR, 'acct-b', 'bridge');
  addSession('unknown', t0 + 5 * HOUR, null, null);
  addRejection('acct-a', 'five_hour', blockedFrom, Math.floor(blockedUntil / 1000), 'anchor-1');

  attributeSessions();
  const row = db().prepare('SELECT account_uuid FROM sessions WHERE session_id = ?').get('unknown');
  assert.notEqual(row.account_uuid, 'acct-a');
});

test('bridge attribution is authoritative and never overwritten', () => {
  reset();
  const t0 = Date.UTC(2026, 8, 1, 0, 0, 0);
  addAccount('acct-a');
  addAccount('acct-b');
  addSession('anchor-1', t0, 'acct-b', 'bridge');
  addSession('fixed', t0 + HOUR, 'acct-a', 'bridge');
  addSession('anchor-2', t0 + 2 * HOUR, 'acct-b', 'bridge');

  attributeSessions();
  const row = db().prepare('SELECT account_uuid, account_source FROM sessions WHERE session_id = ?').get('fixed');
  assert.equal(row.account_uuid, 'acct-a');
  assert.equal(row.account_source, 'bridge');
});

/* ------------------------------------------------------------------ billing */

const { billingPeriod } = await import('../src/billing.js');

test('the billing period is projected forward from the subscription start', () => {
  const start = '2026-01-15T10:00:00Z';
  const now = Date.parse('2026-09-20T00:00:00Z');
  const p = billingPeriod(start, 'month', now);
  // The 15th is the anchor, so the period in force on the 20th ends next month.
  assert.equal(new Date(p.end).getDate(), 15);
  assert.ok(p.end > now, 'the period end is in the future');
  assert.ok(p.start <= now, 'the period has already started');
  assert.ok(p.percentElapsed > 0 && p.percentElapsed < 100);
});

test('a subscription that starts on the 31st bills on short months too', () => {
  // February has no 31st; billing lands on the last day rather than skipping.
  const p = billingPeriod('2026-01-31T00:00:00Z', 'month', Date.parse('2026-02-10T00:00:00Z'));
  const end = new Date(p.end);
  assert.equal(end.getMonth(), 1, 'ends in February');
  assert.equal(end.getDate(), 28, 'clamped to the last day of the month');
});

test('an annual cycle advances a year at a time', () => {
  const p = billingPeriod('2024-03-05T00:00:00Z', 'year', Date.parse('2026-09-01T00:00:00Z'));
  assert.equal(new Date(p.end).getFullYear(), 2027);
  assert.equal(new Date(p.end).getMonth(), 2);
});

test('a period is always reported as an estimate', () => {
  const p = billingPeriod('2026-01-15T10:00:00Z', 'month', Date.parse('2026-09-20T00:00:00Z'));
  assert.equal(p.estimated, true);
  assert.match(p.assumption, /projected from the subscription start/);
});

test('a missing or unparseable start date yields no period', () => {
  assert.equal(billingPeriod(null), null);
  assert.equal(billingPeriod('not a date'), null);
});

/* ------------------------------------------------- profile-based attribution */

test('a session is attributed to whoever was signed into its profile', () => {
  reset();
  const t0 = Date.UTC(2026, 8, 1, 0, 0, 0);
  addAccount('work');
  addAccount('personal');
  // Two profiles, each with its own signed-in account.
  db().prepare(`INSERT INTO account_observations (ts, config_dir, account_uuid, source)
                VALUES (?,?,?,'backup')`).run(t0, '/home/me/.claude-work', 'work');
  db().prepare(`INSERT INTO account_observations (ts, config_dir, account_uuid, source)
                VALUES (?,?,?,'backup')`).run(t0, '/home/me/.claude-personal', 'personal');

  db().prepare(`INSERT INTO sessions (session_id, first_ts, last_ts, config_dir) VALUES (?,?,?,?)`)
    .run('s-work', t0 + 5 * HOUR, t0 + 5 * HOUR, '/home/me/.claude-work');
  db().prepare(`INSERT INTO sessions (session_id, first_ts, last_ts, config_dir) VALUES (?,?,?,?)`)
    .run('s-personal', t0 + 5 * HOUR, t0 + 5 * HOUR, '/home/me/.claude-personal');

  attributeSessions();
  const w = db().prepare('SELECT account_uuid, account_source FROM sessions WHERE session_id = ?').get('s-work');
  const p = db().prepare('SELECT account_uuid, account_source FROM sessions WHERE session_id = ?').get('s-personal');
  assert.equal(w.account_uuid, 'work');
  assert.equal(w.account_source, 'profile');
  assert.equal(p.account_uuid, 'personal', 'concurrent profiles do not bleed into each other');
});

test('an account\'s spend over a range counts every call in it, before the frozen line and after', async () => {
  reset();
  const { accountAggregates, accountSpend, invalidateAggregates } = await import('../src/aggregates.js');
  const now = Date.now();
  db().prepare("INSERT INTO sessions (session_id, first_ts, account_uuid) VALUES ('s', ?, 'acct')").run(now - 5 * HOUR);
  addEvent('s', now - 4 * HOUR, 1);
  addEvent('s', now - 2 * HOUR, 2);
  addEvent('s', now - MIN, 4);
  invalidateAggregates();
  accountAggregates(now);                       // the line is drawn: calls before it are kept
  assert.deepEqual(accountSpend('acct', now - 3 * HOUR, now), { cost: 6, events: 2 });
  assert.deepEqual(accountSpend('acct', now - 5 * HOUR, now), { cost: 7, events: 3 });

  addEvent('s', now - 30_000, 8);               // a new call, after the line
  assert.deepEqual(accountSpend('acct', now - 3 * HOUR, now), { cost: 14, events: 3 });
  assert.deepEqual(accountSpend('acct', now - 5 * HOUR, now - HOUR), { cost: 3, events: 2 }, 'a range that ends before the line');

  // An old call corrected, as a late /login record re-attributes it: the kept sums go with the line.
  db().prepare("UPDATE events SET account_uuid = 'other' WHERE cost_usd = 2").run();
  invalidateAggregates();
  assert.deepEqual(accountSpend('acct', now - 3 * HOUR, now), { cost: 12, events: 2 });
});

test('the charts and the session list count every call, kept or new, and only those in range', async () => {
  reset();
  const api = await import('../src/api.js');
  const { accountAggregates, invalidateAggregates } = await import('../src/aggregates.js');
  const now = Date.now();
  const DAY = 24 * HOUR;
  db().prepare(`INSERT INTO sessions (session_id, first_ts, last_ts, account_uuid) VALUES
    ('mine', ?, ?, 'acct'), ('theirs', ?, ?, 'other')`).run(now - 3 * DAY, now - MIN, now - 6 * HOUR, now - 5 * HOUR);
  addEvent('mine', now - 3 * DAY, 1);           // outside a day's range
  addEvent('mine', now - DAY - MIN, 2);         // a minute before it begins
  addEvent('mine', now - DAY + MIN, 4);         // a minute after: same quarter hour, counted
  addEvent('mine', now - 3 * HOUR, 8);
  addEvent('theirs', now - 5 * HOUR, 16);
  addEvent('mine', now - MIN, 32);              // after the line
  invalidateAggregates();
  accountAggregates(now);

  const day = () => api.history(1).reduce((s, d) => s + d.cost, 0);
  const models = (acct) => api.modelBreakdown(7, acct).map((m) => [m.events, m.cost]);
  const list = (acct) => api.sessions(40, acct).map((s) => [s.session_id, s.events, s.cost, s.accounts.map((a) => a.accountUuid)]);
  for (let i = 0; i < 2; i++) {                 // worked out, then read from what was kept
    assert.equal(day(), 4 + 8 + 16 + 32);
    assert.deepEqual(models(), [[6, 63]]);
    assert.deepEqual(models('acct'), [[5, 47]]);
    assert.deepEqual(list(), [['mine', 5, 47, ['acct']], ['theirs', 1, 16, ['other']]]);
    assert.deepEqual(list('other'), [['theirs', 1, 16, ['other']]]);
  }
  assert.equal(api.history(7).reduce((s, d) => s + d.events, 0), 6);

  addEvent('mine', now - 30_000, 64);           // new: read as it comes
  assert.equal(day(), 124);
  assert.deepEqual(list('acct'), [['mine', 6, 111, ['acct']]]);

  // A call behind the line moved to another account, as a late /login moves it: the kept sums go.
  db().prepare("UPDATE events SET account_uuid = 'other' WHERE cost_usd = 8").run();
  invalidateAggregates();
  accountAggregates(now);
  assert.deepEqual(models('acct'), [[5, 103]]);
  assert.deepEqual(list(), [['mine', 6, 111, ['acct', 'other']], ['theirs', 1, 16, ['other']]]);
});

test('the window read again on the next push is the one rebuilt from every call', async () => {
  reset();
  const { resetWindowCache } = await import('../src/windows.js');
  const { accountAggregates, invalidateAggregates } = await import('../src/aggregates.js');
  const t0 = Date.UTC(2026, 8, 3, 0, 0, 0);
  db().prepare("INSERT INTO sessions (session_id, first_ts, account_uuid) VALUES ('w', ?, 'acct')").run(t0);
  // Both windows read as the next push reads them, from what the last one kept; then rebuilt from nothing.
  const step = (now) => {
    const kept = { five: currentWindow('acct', 'five_hour', now), seven: currentWindow('acct', 'seven_day', now) };
    resetWindowCache();
    const rebuilt = { five: currentWindow('acct', 'five_hour', now), seven: currentWindow('acct', 'seven_day', now) };
    assert.deepEqual(kept, rebuilt, `at +${(now - t0) / HOUR}h`);
    return kept;
  };
  addEvent('w', t0 + HOUR + 7 * MIN, 1);
  addEvent('w', t0 + 2 * HOUR, 2);
  resetWindowCache();
  invalidateAggregates();
  accountAggregates(t0 + 4 * HOUR);              // part of each window frozen, part live
  step(t0 + 3 * HOUR);

  addEvent('w', t0 + 4 * HOUR, 4);              // inside the open window
  const open = step(t0 + 4.5 * HOUR);
  assert.equal(open.five.cost, 7);
  assert.equal(open.five.start, t0 + HOUR);

  addEvent('w', t0 + 7 * HOUR, 8);              // past its end: a new window opens
  const next = step(t0 + 7.5 * HOUR);
  assert.equal(next.five.start, t0 + 7 * HOUR);
  assert.equal(next.five.cost, 8);
  assert.equal(next.seven.cost, 15);

  const lapsed = step(t0 + 13 * HOUR).five;     // no calls since: it lapsed
  assert.equal(lapsed.active, false);
  assert.equal(lapsed.lapsed, true);
});

test('attributing sessions again writes nothing until the answer moves, and then follows it', () => {
  reset();
  const t0 = Date.UTC(2026, 8, 2, 0, 0, 0);
  addAccount('first');
  addAccount('second');
  const dir = '/home/me/.claude';
  const observe = (ts, account) => db().prepare(`INSERT INTO account_observations (ts, config_dir, account_uuid, source)
    VALUES (?,?,?,'backup')`).run(ts, dir, account);
  observe(t0, 'first');
  db().prepare('INSERT INTO sessions (session_id, first_ts, last_ts, config_dir) VALUES (?,?,?,?)').run('late', t0 + 5 * HOUR, t0 + 5 * HOUR, dir);
  const acct = () => db().prepare("SELECT account_uuid a FROM sessions WHERE session_id = 'late'").get().a;
  const writes = () => db().prepare('SELECT total_changes() n').get().n;

  attributeSessions();
  assert.equal(acct(), 'first');
  const before = writes();
  attributeSessions();
  attributeSessions();
  assert.equal(writes(), before, 'the same answers are not written again');

  // The profile was seen on another account before the session began: the answer moves.
  observe(t0 + 4 * HOUR, 'second');
  attributeSessions();
  assert.equal(acct(), 'second', 'a new observation is read, not the ones kept from before');
});

test('a profile that changed accounts attributes by date, not by latest', () => {
  reset();
  const t0 = Date.UTC(2026, 8, 1, 0, 0, 0);
  const dir = '/home/me/.claude';
  addAccount('old');
  addAccount('new');
  db().prepare(`INSERT INTO account_observations (ts, config_dir, account_uuid, source)
                VALUES (?,?,?,'backup')`).run(t0, dir, 'old');
  db().prepare(`INSERT INTO account_observations (ts, config_dir, account_uuid, source)
                VALUES (?,?,?,'backup')`).run(t0 + 10 * HOUR, dir, 'new');

  for (const [id, at] of [['before', t0 + 2 * HOUR], ['after', t0 + 20 * HOUR]]) {
    db().prepare('INSERT INTO sessions (session_id, first_ts, last_ts, config_dir) VALUES (?,?,?,?)')
      .run(id, at, at, dir);
  }
  attributeSessions();
  assert.equal(db().prepare('SELECT account_uuid a FROM sessions WHERE session_id=?').get('before').a, 'old');
  assert.equal(db().prepare('SELECT account_uuid a FROM sessions WHERE session_id=?').get('after').a, 'new');
});

/* ------------------------------------------------- one response, one charge */

test('a multi-block response is billed once, not once per content block', async () => {
  reset();
  // Claude Code writes one JSONL line per content block, each repeating the
  // SAME usage totals. Counting per line inflated real usage by ~2x overall.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-profile-'));
  const proj = path.join(root, 'projects', '-tmp-demo');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(root, 'settings.json'), '{}');

  const usage = {
    input_tokens: 100, output_tokens: 2000, cache_read_input_tokens: 500_000,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
  };
  const blocks = ['text', 'tool_use', 'tool_use', 'thinking'];
  const lines = blocks.map((b, i) => JSON.stringify({
    type: 'assistant', uuid: `line-${i}`, timestamp: '2026-09-01T10:00:00.000Z',
    sessionId: 'sess-1', requestId: 'req_same', cwd: '/tmp/demo',
    message: { id: 'msg_same', model: 'claude-opus-5', content: [{ type: b }], usage },
  }));
  fs.writeFileSync(path.join(proj, 'sess-1.jsonl'), lines.join('\n') + '\n');

  const { ingestAll } = await import('../src/ingest.js');
  await ingestAll({ profiles: [{ dir: root, name: 'demo', projectsDir: path.join(root, 'projects') }] });

  const row = db().prepare('SELECT COUNT(*) n, SUM(cache_read) cr FROM events').get();
  assert.equal(row.n, 1, `${blocks.length} lines are one API response`);
  assert.equal(row.cr, 500_000, 'usage counted once, not multiplied by block count');
  fs.rmSync(root, { recursive: true, force: true });
});

test('a response whose later line says more is counted at what it said last', async () => {
  reset();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-profile-'));
  const proj = path.join(root, 'projects', '-tmp-demo');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(root, 'settings.json'), '{}');
  const line = (i, output, extra = {}) => JSON.stringify({
    type: 'assistant', uuid: `line-${i}`, timestamp: '2026-09-01T10:00:00.000Z', sessionId: 'sess-1', requestId: 'req_1', cwd: '/tmp/demo',
    message: { id: 'msg_1', model: 'claude-opus-5-5', content: [{ type: 'text' }],
      usage: { input_tokens: 2, output_tokens: output, cache_read_input_tokens: 197_086, cache_creation_input_tokens: 4631, ...extra } },
  });
  // As seen on 2026-11-13: 16 output tokens on the first line, 2,586 on the last.
  const file = path.join(proj, 'sess-1.jsonl');
  fs.writeFileSync(file, [line(0, 16), line(1, 2586), line(2, 16)].join('\n') + '\n');
  const { ingestAll } = await import('../src/ingest.js');
  const profiles = [{ dir: root, name: 'demo', projectsDir: path.join(root, 'projects') }];
  await ingestAll({ profiles });
  const row = () => db().prepare('SELECT COUNT(*) n, output_tokens o, cost_usd c FROM events').get();
  assert.equal(row().n, 1);
  assert.equal(row().o, 2586, 'the larger count stands, and a smaller repeat after it does not lower it');
  assert.ok(Math.abs(row().c - costOf('claude-opus-5-5', { input: 2, output: 2586, cacheRead: 197_086, cacheWrite5m: 4631 })) < 1e-12);
  // A later line that adds web searches adds their price.
  fs.appendFileSync(file, line(3, 2586, { server_tool_use: { web_search_requests: 3 } }) + '\n');
  await ingestAll({ profiles });
  assert.ok(Math.abs(row().c - costOf('claude-opus-5-5', { input: 2, output: 2586, cacheRead: 197_086, cacheWrite5m: 4631, webSearch: 3 })) < 1e-12,
    'a repeat that adds web searches raises the call by them');
  fs.rmSync(root, { recursive: true, force: true });
});

test('fast mode costs double and a web search a cent', () => {
  assert.equal(costOf('claude-opus-5-5', { input: 1_000_000, speed: 'fast' }), 8);
  assert.equal(costOf('claude-opus-5-5', { output: 1_000_000, speed: 'fast' }), 40);
  assert.equal(costOf('claude-opus-5-5', { webSearch: 1000 }), 10);
});

test('history is never attributed backwards to a newly signed-in account', () => {
  reset();
  const dir = '/home/me/.claude';
  const july = Date.UTC(2026, 6, 1);
  const today = Date.UTC(2026, 8, 10, 10, 0);
  addAccount('old-account');
  addAccount('just-logged-in');

  // Config backups rotate, so the only snapshot left is from minutes ago.
  db().prepare(`INSERT INTO account_observations (ts, config_dir, account_uuid, source)
                VALUES (?,?,?,'backup')`).run(today, dir, 'just-logged-in');
  // But a bridge-attributed session proves who was using the profile in July.
  db().prepare(`INSERT INTO sessions (session_id, first_ts, last_ts, config_dir, account_uuid, account_source)
                VALUES (?,?,?,?,?, 'bridge')`).run('known', july, july, dir, 'old-account');
  // The session under test predates the surviving snapshot.
  db().prepare('INSERT INTO sessions (session_id, first_ts, last_ts, config_dir) VALUES (?,?,?,?)')
    .run('old-work', july + HOUR, july + HOUR, dir);

  attributeSessions();
  const got = db().prepare('SELECT account_uuid a FROM sessions WHERE session_id=?').get('old-work').a;
  assert.notEqual(got, 'just-logged-in', 'July usage must not land on an account that appeared in September');
  assert.equal(got, 'old-account');
});


/* ------------------------------------------------------ per-call attribution */

function rawEvent(id, sessionId, ts, configDir) {
  db().prepare(`INSERT INTO events (call_id, ts, session_id, model, cost_usd, config_dir)
                VALUES (?,?,?,'claude-opus-5',1,?)`).run(id, ts, sessionId, configDir);
}
const acctOf = (id) => db().prepare('SELECT account_uuid a FROM events WHERE call_id = ?').get(id).a;

test('a session that follows a /login bills each account for its own part', () => {
  reset();
  const dir = '/home/me/.claude';
  const t0 = Date.UTC(2026, 8, 11, 13, 0);
  const sw = t0 + 3 * HOUR;                      // the /login
  db().prepare("INSERT INTO accounts (account_uuid, email) VALUES ('old', 'old@x.com'), ('new', 'new@x.com')").run();
  db().prepare('INSERT INTO sessions (session_id, first_ts, last_ts, config_dir) VALUES (?,?,?,?)').run('s', t0, sw + HOUR, dir);
  // The running session writes a context record at start, and again at the switch.
  db().prepare("INSERT INTO identity_points (session_id, ts, email, source) VALUES ('s', ?, 'old@x.com', 'context')").run(t0);
  db().prepare("INSERT INTO identity_points (session_id, ts, email, source) VALUES ('s', ?, 'new@x.com', 'context')").run(sw);
  rawEvent('before', 's', sw - MIN, dir);
  rawEvent('after', 's', sw + MIN, dir);

  attributeEvents({ all: true });
  assert.equal(acctOf('before'), 'old');
  assert.equal(acctOf('after'), 'new', 'calls after the switch must not stay on the old account');
});

test('the whole history is settled a page at a time while other work goes on, and is not owed twice under the same rules', async () => {
  reset();
  db().exec("DELETE FROM meta WHERE key = 'attribution_rules'");
  const dir = '/home/me/.claude';
  const t0 = Date.UTC(2026, 8, 11, 13, 0);
  db().prepare("INSERT INTO accounts (account_uuid, email) VALUES ('mine', 'mine@x.com')").run();
  db().prepare('INSERT INTO sessions (session_id, first_ts, last_ts, config_dir) VALUES (?,?,?,?)').run('s', t0, t0 + HOUR, dir);
  db().prepare("INSERT INTO identity_points (session_id, ts, email, source) VALUES ('s', ?, 'mine@x.com', 'context')").run(t0);
  rawEvent('seed', 's', t0 + 1, dir);
  const cols = db().prepare("SELECT name FROM pragma_table_info('events') WHERE name NOT IN ('call_id', 'ts', 'account_uuid')").all().map((c) => c.name).join(', ');
  // More than two pages, each call on an account it was never on; the last ones are recent.
  db().exec(`WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < 45000)
    INSERT INTO events (call_id, ts, account_uuid, ${cols}) SELECT 'c' || i, ${t0} + i, 'wrong', ${cols} FROM n, events WHERE call_id = 'seed'`);
  const before = t0 + 44_000;
  const wrong = () => db().prepare("SELECT COUNT(*) n FROM events WHERE account_uuid IS 'wrong'").get().n;
  assert.equal(settledUnderTheseRules(), false);

  const left = [];
  const r = await attributeHistory({ before, pause: 0, turn: async (fn) => { await fn(); left.push(wrong()); } });
  assert.ok(left.length > 3 && left[0] > left[1] && left[1] > left[2], `other work gets its turn between pages: ${left}`);
  assert.equal(r.minChangedTs, t0 + 1);
  assert.equal(wrong(), 1_001, 'calls from the line on are the re-checks\' own');
  assert.equal(settledUnderTheseRules(), true);

  // The re-check takes those, across pages as well, and the ones nobody settled.
  db().exec("UPDATE events SET account_uuid = NULL WHERE ts < " + (t0 + 30_000));
  assert.equal(attributeEvents({ since: t0 + 30_000 }).changed, 29_999 + 1_001);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM events WHERE account_uuid IS NOT 'mine'").get().n, 0);
});

test('the rules calls are billed by follow every new record, from whichever process wrote it', () => {
  reset();
  const dir = '/home/me/.claude';
  const t0 = Date.UTC(2026, 8, 12, 13, 0);
  db().prepare("INSERT INTO accounts (account_uuid, email) VALUES ('old', 'old@x.com'), ('new', NULL)").run();
  db().prepare('INSERT INTO sessions (session_id, first_ts, last_ts, config_dir) VALUES (?,?,?,?)').run('s', t0, t0 + 5 * HOUR, dir);
  db().prepare("INSERT INTO identity_points (session_id, ts, email, source) VALUES ('s', ?, 'old@x.com', 'context')").run(t0);
  rawEvent('first', 's', t0 + MIN, dir);
  attributeEvents({ all: true });
  assert.equal(acctOf('first'), 'old');

  // A /login lands after the rules were built: they must be built again.
  db().prepare("INSERT INTO identity_points (session_id, ts, email, source) VALUES ('s', ?, 'new@x.com', 'context')").run(t0 + HOUR);
  rawEvent('second', 's', t0 + HOUR + MIN, dir);
  attributeEvents({ all: true });
  assert.notEqual(acctOf('second'), 'new', 'an email no account has yet names no account');

  // The account learns its email: a change to a row, not a new one.
  db().prepare("UPDATE accounts SET email = 'new@x.com' WHERE account_uuid = 'new'").run();
  attributeEvents({ all: true });
  assert.equal(acctOf('second'), 'new');
  assert.equal(acctOf('first'), 'old');

  // Another tracker process writes through its own connection; the count is the database's, so it moves too.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const other = new DatabaseSync(path.join(process.env.CLAUDE_TRACKER_DIR, 'tracker.db'));
  other.exec('PRAGMA busy_timeout = 5000');
  other.prepare("INSERT INTO identity_points (session_id, ts, email, source) VALUES ('s', ?, 'old@x.com', 'context')").run(t0 + 2 * HOUR);
  other.close();
  rawEvent('third', 's', t0 + 2 * HOUR + MIN, dir);
  attributeEvents({ all: true });
  assert.equal(acctOf('third'), 'old');
});

test('a record no call can place is left alone, and does not have the rules rebuilt on every refresh', async () => {
  reset();
  const { placeRecords } = await import('../src/ingest.js');
  const rev = () => db().prepare("SELECT n FROM revs WHERE name = 'resolver'").get()?.n ?? 0;
  const t0 = Date.UTC(2026, 8, 13, 13, 0);
  db().prepare("INSERT INTO identity_points (session_id, ts, email, source) VALUES ('quiet', ?, 'a@x.com', 'context')").run(t0);
  const before = rev();
  assert.equal(placeRecords().placed, 0, 'its session made no call to say which profile');
  assert.equal(placeRecords().placed, 0);
  assert.equal(rev(), before, 'nothing changed, so nothing has to be built again');

  rawEvent('q1', 'quiet', t0 + MIN, '/home/me/.claude');
  assert.equal(placeRecords().placed, 1);
  assert.equal(db().prepare("SELECT config_dir c FROM identity_points WHERE session_id = 'quiet'").get().c, '/home/me/.claude');
  assert.ok(rev() > before, 'a record placed is news to the rules');
});

test('a background job keeps its own account when the profile switches', () => {
  reset();
  const dir = '/home/me/.claude';
  const t0 = Date.UTC(2026, 8, 11, 13, 0);
  const sw = t0 + HOUR;
  db().prepare("INSERT INTO accounts (account_uuid, email) VALUES ('old', 'old@x.com'), ('new', 'new@x.com')").run();
  // The profile moved to the new account...
  db().prepare("INSERT INTO account_observations (ts, config_dir, account_uuid, source) VALUES (?, ?, 'old', 'watch')").run(t0, dir);
  db().prepare("INSERT INTO account_observations (ts, config_dir, account_uuid, source) VALUES (?, ?, 'new', 'watch')").run(sw, dir);
  // The tracker was watching, so it left a heartbeat every few minutes.
  db().prepare("INSERT INTO account_observations (ts, config_dir, account_uuid, source) VALUES (?, ?, 'new', 'watch')").run(sw + 30 * MIN, dir);
  // ...but the job's own transcript still says the old one after the switch.
  db().prepare('INSERT INTO sessions (session_id, first_ts, last_ts, config_dir) VALUES (?,?,?,?)').run('job', t0, sw + HOUR, dir);
  db().prepare("INSERT INTO identity_points (session_id, ts, email, source) VALUES ('job', ?, 'old@x.com', 'context')").run(sw + 30 * MIN);
  rawEvent('job-call', 'job', sw + 40 * MIN, dir);
  // An ordinary session with no records of its own follows the profile.
  db().prepare('INSERT INTO sessions (session_id, first_ts, last_ts, config_dir) VALUES (?,?,?,?)').run('plain', sw, sw + HOUR, dir);
  rawEvent('plain-call', 'plain', sw + 40 * MIN, dir);

  attributeEvents({ all: true });
  assert.equal(acctOf('job-call'), 'old', "the session's own record outranks the profile");
  assert.equal(acctOf('plain-call'), 'new');
});

/* --------------------------------------------------------- schema rebuilds */

test('account rows survive a schema rebuild', async () => {
  // Plan tier and subscription dates come from config snapshots that rotate
  // away within hours; a rebuild that drops them loses them for good.
  const { spawnSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-rebuild-'));
  const dbUrl = new URL('../src/db.js', import.meta.url).href;
  const run = (code) => spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code],
    { env: { ...process.env, CLAUDE_TRACKER_DIR: dir }, encoding: 'utf8' });

  let r = run(`const { db } = await import('${dbUrl}');
    db().prepare("INSERT INTO accounts (account_uuid, email, rate_limit_tier, subscription_at, label) VALUES ('keep', 'k@x.com', 'max_20x', '2026-09-10T12:00:00Z', 'mine')").run();
    db().prepare("UPDATE meta SET value = '1' WHERE key = 'schema_version'").run();`);
  assert.equal(r.status, 0, r.stderr);

  // Reopening at an older version forces a rebuild.
  r = run(`const { db } = await import('${dbUrl}');
    const row = db().prepare("SELECT email, rate_limit_tier, subscription_at, label FROM accounts WHERE account_uuid = 'keep'").get();
    const v = db().prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value;
    console.log(JSON.stringify({ row, rebuilt: v !== '1' }));`);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim());
  assert.equal(out.rebuilt, true, 'the rebuild actually ran');
  assert.deepEqual({ ...out.row }, { email: 'k@x.com', rate_limit_tier: 'max_20x', subscription_at: '2026-09-10T12:00:00Z', label: 'mine' });
  fs.rmSync(dir, { recursive: true, force: true });
});


/* ------------------------------------------------------ refusals as evidence */

const point = (sid, ts, { account = null, email = null, source }) =>
  db().prepare('INSERT INTO identity_points (session_id, ts, email, account_uuid, source) VALUES (?,?,?,?,?)').run(sid, ts, email, account, source);
const session = (sid, t0, dir) =>
  db().prepare('INSERT INTO sessions (session_id, first_ts, last_ts, config_dir) VALUES (?,?,?,?)').run(sid, t0, t0 + 6 * HOUR, dir);
const refuse = (sid, ts, resetsAtMs, type = 'five_hour') =>
  db().prepare("INSERT INTO limit_events (ts, session_id, limit_type, resets_at, status) VALUES (?,?,?,?, 'rejected')")
    .run(ts, sid, type, Math.floor(resetsAtMs / 1000));

test('sessions refused together are on one account, whatever stale records say', () => {
  reset();
  const t0 = Date.UTC(2026, 8, 10, 12, 0);
  db().prepare("INSERT INTO accounts (account_uuid, email) VALUES ('A', 'a@x.com'), ('B', 'b@x.com')").run();
  for (const s of ['s1', 's2', 's3']) session(s, t0, '/home/me/.claude');
  point('s1', t0, { account: 'A', source: 'bridge' });
  point('s2', t0, { account: 'A', source: 'bridge' });
  point('s3', t0, { account: 'B', source: 'bridge' });                 // stale
  point('s3', t0 + HOUR, { email: 'a@x.com', source: 'context' });     // its own signed-in record
  for (const s of ['s1', 's2', 's3']) refuse(s, t0 + 2 * HOUR, t0 + 5 * HOUR);
  attributeEvents({ all: true });
  assert.deepEqual(db().prepare('SELECT DISTINCT account_uuid a FROM limit_events').all().map((r) => r.a), ['A']);
});

test('calls made while an account was refused belong to the account the session moved to', () => {
  reset();
  const t0 = Date.UTC(2026, 8, 10, 12, 0), dir = '/home/me/.claude';
  db().prepare("INSERT INTO accounts (account_uuid, email) VALUES ('A', 'a@x.com'), ('B', 'b@x.com')").run();
  session('s', t0, dir);
  point('s', t0, { account: 'A', source: 'bridge' });                  // the bridge keeps saying A
  refuse('s', t0 + HOUR, t0 + 5 * HOUR);                               // A is refused...
  point('s', t0 + 3 * HOUR, { email: 'b@x.com', source: 'context' });  // ...and the session is next seen on B
  rawEvent('before', 's', t0 + 30 * MIN, dir);
  rawEvent('during', 's', t0 + 2 * HOUR, dir);
  rawEvent('after', 's', t0 + 4 * HOUR, dir);
  attributeEvents({ all: true });
  assert.equal(acctOf('before'), 'A');
  assert.equal(acctOf('during'), 'B', 'A could not serve anything between its refusal and reset');
  assert.equal(acctOf('after'), 'B');
});

test('an account never holds two overlapping windows of the same kind', () => {
  reset();
  const t0 = Date.UTC(2026, 8, 10, 12, 0);
  db().prepare("INSERT INTO accounts (account_uuid, email) VALUES ('A', 'a@x.com'), ('B', 'b@x.com')").run();
  session('s1', t0, '/d1'); session('s2', t0, '/d2'); session('s3', t0, '/d3');
  point('s1', t0, { email: 'a@x.com', source: 'context' });
  refuse('s1', t0 + HOUR, t0 + 5 * HOUR);                              // A's window: t0 .. t0+5h
  point('s2', t0, { account: 'A', source: 'bridge' });
  point('s3', t0, { account: 'B', source: 'bridge' });
  refuse('s2', t0 + 2 * HOUR, t0 + 6 * HOUR);                          // overlaps A's window,
  refuse('s3', t0 + 2 * HOUR, t0 + 6 * HOUR);                          // so it cannot be A's too
  attributeEvents({ all: true });
  const owner = (sid) => db().prepare('SELECT account_uuid a FROM limit_events WHERE session_id = ?').get(sid).a;
  assert.equal(owner('s1'), 'A');
  assert.equal(owner('s2'), 'B');
  assert.equal(owner('s3'), 'B');
});

test('every row survives a schema upgrade, not just account details', async () => {
  const { spawnSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-upgrade-'));
  const dbUrl = new URL('../src/db.js', import.meta.url).href;
  const run = (code) => spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code],
    { env: { ...process.env, CLAUDE_TRACKER_DIR: dir }, encoding: 'utf8' });
  let r = run(`const { db } = await import('${dbUrl}');
    db().prepare("INSERT INTO events (call_id, ts, cost_usd) VALUES ('kept', 1, 2.5)").run();
    db().prepare("INSERT INTO limit_events (ts, limit_type, resets_at, status) VALUES (1, 'five_hour', 99, 'rejected')").run();
    db().prepare("UPDATE meta SET value = '1' WHERE key = 'schema_version'").run();`);
  assert.equal(r.status, 0, r.stderr);
  r = run(`const { db } = await import('${dbUrl}');
    console.log(JSON.stringify({ e: db().prepare("SELECT cost_usd c FROM events WHERE call_id = 'kept'").get(),
      l: db().prepare('SELECT COUNT(*) n FROM limit_events').get().n,
      idx: db().prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events'").get().n }));`);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim());
  assert.equal(out.e?.c, 2.5, 'history the transcripts may no longer hold is kept');
  assert.equal(out.l, 1);
  assert.ok(out.idx >= 4, 'indexes are rebuilt on the new table');
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------- exact utilization */

test('status-line readings become utilization samples, once per change', async () => {
  reset();
  const { ingestLive, LIVE_DIR } = await import('../src/live.js');
  fs.mkdirSync(LIVE_DIR, { recursive: true });
  const base = Date.now();
  const snap = (pct, dt) => fs.writeFileSync(path.join(LIVE_DIR, 'sess-x.json'), JSON.stringify({
    ts: base + dt, session_id: 'sess-x', config_dir: '/home/me/.claude', account_uuid: 'A',
    rate_limits: { five_hour: { used_percentage: pct, resets_at: Math.floor(base / 1000) + 3600 } } }));
  snap(40, 0); ingestLive(); snap(40, 1000); ingestLive(); snap(41.5, 2000); ingestLive();
  const rows = db().prepare("SELECT pct, account_uuid FROM utilization WHERE session_id = 'sess-x' ORDER BY ts").all();
  assert.deepEqual(rows.map((r) => r.pct), [40, 41.5], 'an unchanged reading is not stored again');
  assert.equal(rows[0].account_uuid, 'A');
  fs.rmSync(LIVE_DIR, { recursive: true, force: true });
});

test('a bar anchors to the exact reading and moves with calls made since', async () => {
  reset();
  const { overview } = await import('../src/api.js');
  const now = Date.now();
  db().prepare("INSERT INTO accounts (account_uuid, email, last_seen) VALUES ('A', 'a@x.com', ?)").run(now);
  const reading = now - 10 * MIN;
  db().prepare(`INSERT INTO utilization (ts, session_id, account_uuid, limit_type, pct, resets_at)
                VALUES (?, 'sx', 'A', 'five_hour', 50, ?)`).run(reading, now + 2 * HOUR);
  const call = (id, ts, cost) => db().prepare('INSERT INTO events (call_id, ts, session_id, cost_usd, account_uuid) VALUES (?,?,?,?,?)').run(id, ts, 'sx', cost, 'A');
  call('c1', reading - 30 * MIN, 10);   // $10 had bought 50% -> $0.20 a point
  call('c2', reading + 5 * MIN, 5);     // $5 since -> another 25 points
  const a = overview(now).accounts.find((x) => x.accountUuid === 'A');
  const l = a.limits.find((x) => x.type === 'five_hour');
  assert.equal(l.confidence, 'carried', 'the calls since are an estimate on top of the reading');
  assert.ok(Math.abs(l.percent - 75) < 0.5, `expected ~75%, got ${l.percent}`);
  assert.equal(l.end, now + 2 * HOUR, 'the reset time is the one Claude Code reported');
  db().prepare("DELETE FROM events WHERE call_id = 'c2'").run();
  const plain = overview(now).accounts.find((x) => x.accountUuid === 'A').limits.find((x) => x.type === 'five_hour');
  assert.deepEqual([plain.confidence, Math.round(plain.percent)], ['exact', 50], 'with no calls since, the reading stands as read');
});

test('an old sighting does not claim a profile for months', () => {
  reset();
  const dir = '/home/me/.claude', april = Date.UTC(2026, 3, 9);
  db().prepare("INSERT INTO accounts (account_uuid) VALUES ('old'), ('A')").run();
  db().prepare("INSERT INTO account_observations (ts, config_dir, account_uuid, source) VALUES (?, ?, 'old', 'backup')").run(april, dir);
  const later = april + 150 * 86400e3;
  session('s', later, dir);
  point('s', later, { account: 'A', source: 'bridge' });
  rawEvent('c', 's', later + HOUR, dir);
  attributeEvents({ all: true });
  assert.equal(acctOf('c'), 'A', 'a lone April snapshot knows nothing about September');
});

test('a session refused seconds after the others still moves on at the reset', () => {
  reset();
  const t0 = Date.UTC(2026, 8, 10, 12, 0), dir = '/home/me/.claude';
  db().prepare("INSERT INTO accounts (account_uuid, email) VALUES ('A', 'a@x.com'), ('B', 'b@x.com')").run();
  session('first', t0, dir); session('late', t0, dir);
  point('first', t0, { email: 'a@x.com', source: 'context' });
  refuse('first', t0 + HOUR, t0 + 2 * HOUR);                 // the group's first refusal
  refuse('late', t0 + HOUR + 20_000, t0 + 2 * HOUR);          // this session, 20s later
  point('late', t0 + 3 * HOUR, { email: 'b@x.com', source: 'context' });
  rawEvent('meanwhile', 'first', t0 + 1.5 * HOUR, dir);      // the profile carried on without A
  rawEvent('after-reset', 'late', t0 + 2.5 * HOUR, dir);
  attributeEvents({ all: true });
  assert.equal(acctOf('after-reset'), 'B');
});

test('the watcher leaves a heartbeat, not just changes', async () => {
  reset();
  const { observeAccount } = await import('../src/accounts.js');
  const t0 = Date.UTC(2026, 8, 11, 12, 0), acct = { accountUuid: 'A', configDir: '/home/me/.claude' };
  observeAccount(acct, t0); observeAccount(acct, t0 + 5 * MIN); observeAccount(acct, t0 + 12 * MIN);
  assert.equal(db().prepare('SELECT COUNT(*) n FROM account_observations').get().n, 2);
});

test('the calls leading up to a refusal belong to the refused account', () => {
  reset();
  const t0 = Date.UTC(2026, 8, 10, 12, 0), dir = '/home/me/.claude';
  db().prepare("INSERT INTO accounts (account_uuid, email) VALUES ('A', 'a@x.com'), ('B', 'b@x.com')").run();
  session('s1', t0 - 6 * HOUR, dir); session('s2', t0 - 6 * HOUR, dir);
  point('s1', t0 - 6 * HOUR, { email: 'a@x.com', source: 'context' });
  point('s2', t0 - 6 * HOUR, { account: 'B', source: 'bridge' });    // stale all along
  refuse('s1', t0 + HOUR, t0 + 5 * HOUR);                              // A's window opened at t0
  refuse('s2', t0 + HOUR, t0 + 5 * HOUR);
  rawEvent('pre-window', 's2', t0 - HOUR, dir);
  rawEvent('in-window', 's2', t0 + 30 * MIN, dir);
  attributeEvents({ all: true });
  assert.equal(acctOf('in-window'), 'A', 'refused on A, so its calls inside that window were A');
  assert.equal(acctOf('pre-window'), 'B');
});

test('a session that waits out its limit carries on with the same account', () => {
  reset();
  const t0 = Date.UTC(2026, 8, 9, 2, 30), dir = '/home/me/.claude';
  db().prepare("INSERT INTO accounts (account_uuid, email) VALUES ('A', 'a@x.com'), ('B', 'b@x.com')").run();
  session('s', t0, dir); session('later', t0 + 6 * HOUR, dir);
  point('s', t0, { account: 'A', source: 'bridge' });
  point('later', t0 + 6 * HOUR, { account: 'B', source: 'bridge' });
  rawEvent('opened', 's', t0 + 5 * MIN, dir);
  refuse('s', t0 + 4 * HOUR, t0 + 5 * HOUR);                   // A is full until t0+5h
  rawEvent('in-flight', 's', t0 + 4 * HOUR + 5_000, dir);       // answered just after the refusal
  rawEvent('resumed', 's', t0 + 5 * HOUR + 5 * MIN, dir);       // nothing ran in between
  attributeEvents({ all: true });
  assert.equal(acctOf('in-flight'), 'A');
  assert.equal(acctOf('resumed'), 'A', 'no call ran during the block, so the session waited for A');
});

test('a five-hour window cannot open on an account that hit its weekly limit', () => {
  reset();
  const t0 = Date.UTC(2026, 8, 9, 22, 0), dir = '/home/me/.claude', DAY = 86400e3;
  db().prepare("INSERT INTO accounts (account_uuid, email) VALUES ('A', 'a@x.com'), ('B', 'b@x.com')").run();
  session('old', t0 - 7 * DAY, dir); session('s', t0 - 3 * DAY, dir);
  point('old', t0 - 7 * DAY, { account: 'B', source: 'bridge' });  // B was used here before
  point('s', t0 - 3 * DAY, { account: 'A', source: 'bridge' });    // this bridge keeps naming A
  refuse('s', t0, t0 + 5 * DAY, 'seven_day');                      // A is out for the week...
  rawEvent('after', 's', t0 + 15 * MIN, dir);                       // ...yet the session carried on
  refuse('s', t0 + 3 * HOUR, t0 + 5 * HOUR + 10 * MIN);             // until a window opened at t0+10m filled
  attributeEvents({ all: true });
  const owner = db().prepare("SELECT account_uuid a FROM limit_events WHERE limit_type = 'five_hour'").get().a;
  assert.equal(owner, 'B', 'A could not have opened a window while out for the week');
  assert.equal(acctOf('after'), 'B');
});

test('every session in a profile follows a /login typed into any one of them', () => {
  reset();
  const t0 = Date.UTC(2026, 8, 10, 12, 0), dir = '/home/me/.claude';
  db().prepare("INSERT INTO accounts (account_uuid, email) VALUES ('A', 'a@x.com'), ('B', 'b@x.com')").run();
  session('here', t0, dir); session('other', t0, dir);
  point('here', t0, { email: 'a@x.com', source: 'context' });
  point('other', t0, { email: 'a@x.com', source: 'context' });
  point('here', t0 + HOUR, { email: 'b@x.com', source: 'context' });  // the /login, recorded here only
  rawEvent('other-before', 'other', t0 + 30 * MIN, dir);
  rawEvent('other-after', 'other', t0 + 2 * HOUR, dir);
  attributeEvents({ all: true });
  assert.equal(acctOf('other-before'), 'A');
  assert.equal(acctOf('other-after'), 'B', 'the other session never recorded the switch, but made it');
});

test('readings that share a reset time are one account; a session left behind keeps its own', () => {
  reset();
  const t0 = Date.UTC(2026, 8, 11, 16, 0), dir = '/home/me/.claude';
  db().prepare("INSERT INTO accounts (account_uuid, email) VALUES ('A', 'a@x.com'), ('B', 'b@x.com')").run();
  // The profile moved from A to B while the tracker watched.
  for (let m = 0; m <= 60; m += 10) {
    db().prepare("INSERT INTO account_observations (ts, config_dir, account_uuid, source) VALUES (?, ?, ?, 'watch')")
      .run(t0 + m * MIN, dir, m < 20 ? 'A' : 'B');
  }
  const sids = ['s1', 's2', 's3', 'stale'];
  for (const s of sids) { session(s, t0 - HOUR, dir); point(s, t0 - HOUR, { email: 'a@x.com', source: 'context' }); }
  point('stale', t0 + 45 * MIN, { email: 'a@x.com', source: 'context' });  // this one never picked up the switch
  const read = (sid, resetsAt) => db().prepare(`INSERT INTO utilization (ts, session_id, config_dir, account_uuid, limit_type, pct, resets_at)
    VALUES (?, ?, ?, 'B', 'five_hour', 50, ?)`).run(t0 + 50 * MIN, sid, dir, resetsAt);   // tagged with the profile's account
  for (const s of ['s1', 's2', 's3']) read(s, t0 + 4 * HOUR + 20 * MIN);
  read('stale', t0 + 3 * HOUR);
  attributeEvents({ all: true });
  const tag = (sid) => db().prepare('SELECT account_uuid a FROM utilization WHERE session_id = ?').get(sid).a;
  assert.equal(tag('s1'), 'B');
  assert.equal(tag('stale'), 'A', "its reading carries A's reset time, so it read A's window");
});

test('a bridge record is dated by the line after it, not the one before', async () => {
  reset();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-bridge-'));
  const proj = path.join(root, 'projects', '-tmp-demo');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(root, 'settings.json'), '{}');
  const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } };
  const call = (id, ts) => JSON.stringify({ type: 'assistant', uuid: id, timestamp: ts, sessionId: 'sess-b', cwd: '/tmp/demo',
    message: { id, model: 'claude-opus-5', content: [{ type: 'text' }], usage } });
  fs.writeFileSync(path.join(proj, 'sess-b.jsonl'), [
    call('m1', '2026-09-10T17:35:00.000Z'),
    // Resumed hours later, after a /login: the bridge registers again first.
    JSON.stringify({ type: 'bridge-session', sessionId: 'sess-b', ownerAccountUuid: 'acct-new' }),
    JSON.stringify({ type: 'user', timestamp: '2026-09-10T19:05:00.000Z', sessionId: 'sess-b', message: { role: 'user', content: 'go on' } }),
    call('m2', '2026-09-10T19:05:08.000Z'),
  ].join('\n') + '\n');
  const { ingestAll } = await import('../src/ingest.js');
  await ingestAll({ profiles: [{ dir: root, name: 'demo', projectsDir: path.join(root, 'projects') }] });
  const p = db().prepare("SELECT ts FROM identity_points WHERE source = 'bridge' AND session_id = 'sess-b'").get();
  assert.equal(p?.ts, Date.parse('2026-09-10T19:05:00.000Z'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('bridge records stored under the old dating move to the call that followed', async () => {
  reset();
  const { redateBridgePoints } = await import('../src/ingest.js');
  db().prepare("DELETE FROM meta WHERE key = 'bridge_dating'").run();
  const t1 = Date.UTC(2026, 8, 10, 17, 35), t2 = Date.UTC(2026, 8, 10, 19, 5);
  rawEvent('before', 'sb', t1, '/home/me/.claude');
  rawEvent('resumed', 'sb', t2, '/home/me/.claude');
  point('sb', t1, { account: 'new', source: 'bridge' });
  redateBridgePoints();
  assert.deepEqual(db().prepare("SELECT ts FROM identity_points WHERE session_id = 'sb'").all().map((r) => r.ts), [t2]);
});

test('an idle session is read as of its last call, not the render', async () => {
  reset();
  const { ingestLive, LIVE_DIR } = await import('../src/live.js');
  fs.mkdirSync(LIVE_DIR, { recursive: true });
  const now = Date.now(), lastCallAt = now - HOUR;
  db().prepare("INSERT INTO events (call_id, ts, session_id, cost_usd) VALUES ('idle-call', ?, 'sess-idle', 1)").run(lastCallAt);
  fs.writeFileSync(path.join(LIVE_DIR, 'sess-idle.json'), JSON.stringify({
    ts: now, session_id: 'sess-idle', config_dir: '/home/me/.claude', account_uuid: 'A',
    rate_limits: { five_hour: { used_percentage: 30, resets_at: Math.floor(now / 1000) + 3600 } } }));
  ingestLive();
  assert.equal(db().prepare("SELECT ts FROM utilization WHERE session_id = 'sess-idle'").get().ts, lastCallAt);
  fs.rmSync(LIVE_DIR, { recursive: true, force: true });
});

test('the systemd unit hands every argument over unchanged', async () => {
  const { unitFile } = await import('../src/service.js');
  const unit = unitFile({ args: ['/usr/bin/node', '/a dir/cli.js', '50%d', 'q"uote', '$HOME'], env: { PATH: '/x%y' } });
  // systemd reads %% as %, $$ as $, and unquotes C-style: all verified against a real user unit.
  assert.match(unit, /^ExecStart="\/usr\/bin\/node" "\/a dir\/cli.js" "50%%d" "q\\"uote" "\$\$HOME"$/m);
  assert.match(unit, /^Environment="PATH=\/x%%y"$/m);
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^KillMode=process$/m, 'sessions it started outlive a restart');
  assert.match(unit, /^WantedBy=default.target$/m);
});

test('reinstalling on macOS waits for the old agent to leave before loading the new one', async () => {
  // launchctl bootout returns while the old job is still being torn down, and
  // bootstrapping a label launchd still holds fails with "5: Input/output error".
  // This launchctl behaves that way, so a reinstall over a running agent races.
  const { spawnSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-launchd-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'launchctl'), `#!${process.execPath}
const fs = require('fs'), f = ${JSON.stringify(path.join(dir, 'launchd.json'))};
const s = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
const held = s.loaded || s.leavingUntil > Date.now();
const [cmd] = process.argv.slice(2);
if (cmd === 'print') { if (held) console.log('state = running'); process.exit(held ? 0 : 113); }
if (cmd === 'bootout') { if (!s.loaded) process.exit(3); fs.writeFileSync(f, JSON.stringify({ leavingUntil: Date.now() + 1500 })); }
if (cmd === 'bootstrap') {
  if (held) { console.error('Bootstrap failed: 5: Input/output error'); process.exit(5); }
  fs.writeFileSync(f, JSON.stringify({ loaded: true }));
}`, { mode: 0o755 });

  const serviceUrl = new URL('../src/service.js', import.meta.url).href;
  const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', `
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const { installService, serviceStatus } = await import('${serviceUrl}');
    await installService();
    await installService();
    console.log(serviceStatus().state);`], {
    env: { ...process.env, HOME: dir, CLAUDE_TRACKER_DIR: path.join(dir, 'data'), PATH: `${bin}${path.delimiter}${process.env.PATH}` },
    encoding: 'utf8',
  });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'running');
});

/* ------------------------------------------------------------------ syncing */

test('a sync connection that errors mid-write closes, and takes nothing down with it', async () => {
  // A relay killed mid-transfer errors the socket; readline re-emits that as its
  // own error, and an unhandled one used to crash the whole tracker.
  const { Duplex } = await import('node:stream');
  const { openLink } = await import('../src/sync.js');
  const socket = new Duplex({ read() {}, write(_chunk, _enc, done) { done(); } });
  const link = openLink({ input: socket, output: socket, serial: (fn) => Promise.resolve().then(fn) });
  socket.destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  assert.equal(await link.done, 'write EPIPE');
  assert.equal(link.closed, true);
});

test('rows from another machine keep their profiles apart, and merge without flapping', async () => {
  reset();
  const R = await import('../src/replica.js');
  const me = R.machine().id, other = 'abcdef123456';
  // A profile path crosses as <machine>:<path>, and one naming this machine comes home.
  assert.equal(R.exportDir('/home/me/.claude'), `${me}:/home/me/.claude`);
  assert.equal(R.importDir('/Users/them/.claude', other), `${other}:/Users/them/.claude`);
  assert.equal(R.importDir(`${me}:/home/me/.claude`, other), '/home/me/.claude');
  assert.equal(R.importDir(`${other}:/x`, 'ffffff000000'), `${other}:/x`);

  const cols = Object.keys(R.TABLES.sessions.cols);
  const row = (o) => cols.map((c) => o[c] ?? null);
  db().prepare(`INSERT INTO sessions (session_id, first_ts, last_ts, cwd, config_dir, account_uuid, account_source)
    VALUES ('s1', 100, 500, '/here', '/home/me/.claude', 'guess', 'inferred')`).run();
  // Older news does not overwrite; a bridge record is evidence and is taken.
  R.importBatch(other, 'sessions', cols, [row({ session_id: 's1', first_ts: 50, last_ts: 400, cwd: '/there', config_dir: '/Users/them/.claude', bridge_account: 'owner' })], 1);
  let s = db().prepare('SELECT * FROM sessions WHERE session_id = ?').get('s1');
  assert.deepEqual([s.first_ts, s.last_ts, s.cwd, s.config_dir, s.account_uuid, s.account_source],
    [50, 500, '/here', '/home/me/.claude', 'owner', 'bridge']);
  // Newer news does.
  R.importBatch(other, 'sessions', cols, [row({ session_id: 's1', first_ts: 50, last_ts: 900, cwd: '/there' })], 2);
  s = db().prepare('SELECT cwd, last_ts FROM sessions WHERE session_id = ?').get('s1');
  assert.deepEqual([s.cwd, s.last_ts], ['/there', 900]);
  // The same row again changes nothing, so it is not logged to be sent back.
  const logged = db().prepare('SELECT MAX(seq) m FROM sync_dirty').get().m;
  R.importBatch(other, 'sessions', cols, [row({ session_id: 's1', first_ts: 50, last_ts: 900, cwd: '/there' })], 3);
  assert.equal(db().prepare('SELECT MAX(seq) m FROM sync_dirty').get().m, logged);
  assert.deepEqual(db().prepare('SELECT tbl, cursor FROM sync_cursors WHERE machine_id = ?').all(other).map((r) => ({ ...r })),
    [{ tbl: 'sessions', cursor: 3 }]);

  // A label set here stays; one set there fills a gap.
  const acols = Object.keys(R.TABLES.accounts.cols);
  const arow = (o) => acols.map((c) => o[c] ?? null);
  db().prepare("INSERT INTO accounts (account_uuid, label, last_seen) VALUES ('A', 'mine', 10), ('B', NULL, 10)").run();
  R.importBatch(other, 'accounts', acols, [arow({ account_uuid: 'A', label: 'theirs', last_seen: 20 }), arow({ account_uuid: 'B', label: 'named', last_seen: 20 })], 4);
  assert.deepEqual(db().prepare("SELECT account_uuid a, label FROM accounts WHERE account_uuid IN ('A','B') ORDER BY 1").all().map((r) => [r.a, r.label]),
    [['A', 'mine'], ['B', 'named']]);

  // Malformed rows are refused whole, and the cursor does not move past them.
  assert.throws(() => R.importBatch(other, 'events', ['call_id', 'ts'], [['c1', 'yesterday']], 9), /events\.ts is not a valid number/);
  assert.throws(() => R.importBatch(other, 'nope', [], [], 1), /unknown table/);
  assert.equal(db().prepare("SELECT COUNT(*) n FROM sync_cursors WHERE tbl = 'events'").get().n, 0);
});

test('only calls from another machine are news to the totals other trackers here keep', async () => {
  reset();
  const R = await import('../src/replica.js');
  const other = 'abcdef123456';
  const before = R.importMark().n;
  const scols = Object.keys(R.TABLES.sessions.cols);
  // A session that began hours ago, and a reading: no call total moves until attribution moves a call.
  const s = R.importBatch(other, 'sessions', scols, [scols.map((c) => ({ session_id: 'far', first_ts: 1000, last_ts: 2000 })[c] ?? null)], 1);
  assert.equal(s.calls, null);
  assert.equal(R.importMark().n, before, 'a session alone is not news to them');

  const ecols = Object.keys(R.TABLES.events.cols);
  const call = { call_id: 'far-1', ts: 1500, session_id: 'far', model: 'claude-opus-5' };
  const e = R.importBatch(other, 'events', ecols, [ecols.map((c) => call[c] ?? (R.TABLES.events.cols[c] === 'I!' ? 0 : null))], 1);
  assert.equal(e.calls, 1500);
  const m = R.importMark();
  assert.equal(m.n, before + 1);
  assert.equal(m.since, 1500);
  assert.equal(m.mine, true, 'the tracker that imported them settled them already');
});

/* ---------------------------------------------------- when accounts free up */

const observe = (dir, ts, account) => db().prepare(
  "INSERT INTO account_observations (ts, config_dir, account_uuid, source) VALUES (?,?,?,'watch')").run(ts, dir, account);

test('a session repeating its first email after a /login elsewhere follows the login', async () => {
  reset();
  const { attributeEvents: attribute } = await import('../src/accounts.js');
  const dir = '/home/me/.claude', t0 = Date.UTC(2026, 8, 30, 10, 0);
  db().prepare("INSERT INTO accounts (account_uuid, email) VALUES ('X', 'x@x.com'), ('Y', 'y@x.com')").run();
  session('s1', t0, dir);
  point('s1', t0, { email: 'x@x.com', source: 'context' });
  for (let t = t0; t < t0 + 2 * HOUR; t += 10 * MIN) observe(dir, t, 'X');
  // A /login typed into another session moves the profile, and s1 with it...
  for (let t = t0 + 2 * HOUR; t < t0 + 3 * HOUR; t += 10 * MIN) observe(dir, t, 'Y');
  // ...but s1 goes on writing the email it started with.
  point('s1', t0 + 2 * HOUR + 30 * MIN, { email: 'x@x.com', source: 'context' });
  rawEvent('before', 's1', t0 + HOUR, dir);
  rawEvent('after', 's1', t0 + 2 * HOUR + 40 * MIN, dir);
  attribute({ all: true });
  assert.equal(acctOf('before'), 'X');
  assert.equal(acctOf('after'), 'Y', 'a repeat of the email it started with is not news');
});

test('two accounts sharing a five-hour reset are told apart by their weekly windows', async () => {
  reset();
  const { attributeEvents: attribute } = await import('../src/accounts.js');
  const t0 = Date.UTC(2026, 9, 1, 12, 0), r5 = t0 + 4 * HOUR;
  db().prepare("INSERT INTO accounts (account_uuid, email) VALUES ('A', 'a@x.com'), ('B', 'b@x.com')").run();
  const read = (sid, dir, ts, type, pct, resetsAt) => db().prepare(`INSERT INTO utilization
    (ts, session_id, config_dir, account_uuid, limit_type, pct, resets_at) VALUES (?,?,?,NULL,?,?,?)`).run(ts, sid, dir, type, pct, resetsAt);
  // Two profiles, each watched on its own account, each running a session; both
  // five-hour windows opened in the same ten minutes, so they share a reset.
  for (const [sid, dir, acct, week, pct] of [['sa', '/a', 'A', t0 + 3 * 86400e3, 60], ['sb', '/b', 'B', t0 + 5 * 86400e3, 10]]) {
    session(sid, t0, dir);
    for (let t = t0 - HOUR; t < t0 + 2 * HOUR; t += 10 * MIN) observe(dir, t, acct);
    for (let i = 0; i < 6; i++) {
      const ts = t0 + i * 10 * MIN;
      read(sid, dir, ts, 'five_hour', pct + i, r5);
      read(sid, dir, ts, 'seven_day', pct + 20 + i, week);
    }
    rawEvent(`${sid}-call`, sid, t0 + 30 * MIN, dir);
  }
  attribute({ all: true });
  const filed = (sid, type) => [...new Set(db().prepare('SELECT account_uuid a FROM utilization WHERE session_id = ? AND limit_type = ?').all(sid, type).map((r) => r.a))];
  assert.deepEqual([filed('sa', 'five_hour'), filed('sa', 'seven_day')], [['A'], ['A']]);
  assert.deepEqual([filed('sb', 'five_hour'), filed('sb', 'seven_day')], [['B'], ['B']], 'one reset, two accounts');
  assert.deepEqual([acctOf('sa-call'), acctOf('sb-call')], ['A', 'B']);
});

test('a full window says when its account frees up; one whose time is up reads empty', async () => {
  reset();
  const { overview } = await import('../src/api.js');
  const now = Date.now();
  db().prepare("INSERT INTO accounts (account_uuid, email, last_seen) VALUES ('E', 'e@x.com', ?), ('F', 'f@x.com', ?)").run(now, now);
  db().prepare(`INSERT INTO utilization (ts, session_id, account_uuid, limit_type, pct, resets_at)
                VALUES (?, 'se', 'E', 'five_hour', 100, ?)`).run(now - 5 * MIN, now + HOUR);
  // F used a window that has since run out its five hours.
  db().prepare("INSERT INTO events (call_id, ts, session_id, cost_usd, account_uuid) VALUES ('f1', ?, 'sf', 400, 'F')").run(now - 6 * HOUR);
  const ov = overview(now);
  const e = ov.accounts.find((x) => x.accountUuid === 'E');
  assert.deepEqual(e.available, { now: false, at: now + HOUR, limit: 'five_hour', sure: true });
  const f = ov.accounts.find((x) => x.accountUuid === 'F');
  const f5 = f.limits.find((x) => x.type === 'five_hour');
  assert.deepEqual([f5.active, f5.percent], [false, 0], 'the next request opens a fresh window');
  assert.ok(f5.lastPercent > 0, 'how full it got is kept, as history');
  assert.equal(f.available.now, true);
  assert.notEqual(ov.recommendation?.accountUuid, 'E', 'an account that is out is never recommended');
});

test('an idle session whose numbers change with no call since is read as of now', async () => {
  reset();
  const { ingestLive, LIVE_DIR } = await import('../src/live.js');
  fs.mkdirSync(LIVE_DIR, { recursive: true });
  const now = Date.now(), lastCall = now - HOUR;
  db().prepare("INSERT INTO events (call_id, ts, session_id, cost_usd) VALUES ('idle2', ?, 'sess-fresh', 1)").run(lastCall);
  const snap = (pct, resetsAt, ts) => fs.writeFileSync(path.join(LIVE_DIR, 'sess-fresh.json'), JSON.stringify({
    ts, session_id: 'sess-fresh', config_dir: '/home/me/.claude', account_uuid: 'A',
    rate_limits: { five_hour: { used_percentage: pct, resets_at: Math.floor(resetsAt / 1000) } } }));
  snap(30, now + HOUR, now - 10 * MIN);
  ingestLive();
  // The first reading after the call is that call's numbers...
  // ...but a /login or a resume fetches new ones without a call: those are as new as the render.
  snap(5, now + 4 * HOUR, now);
  ingestLive();
  const at = db().prepare("SELECT pct, ts FROM utilization WHERE session_id = 'sess-fresh' ORDER BY ts").all().map((r) => [r.pct, r.ts]);
  assert.deepEqual(at, [[30, lastCall], [5, now]]);
  fs.rmSync(LIVE_DIR, { recursive: true, force: true });
});

test('queries bind by bare ?, which every Node that runs the tracker supports', () => {
  // Node 22.13 to 24.0 bind arguments only to bare ?: a ?1 there fails "column index out of range".
  const dir = path.join(import.meta.dirname, '..', 'src');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, f), 'utf8'), /[=(,\s]\?\d/, f);
  }
});

test('the data folder and the index are this user\'s alone, those made before included', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ct-modes-')), 'deep', 'tracker');
  const env = { ...process.env, CLAUDE_TRACKER_DIR: dir };
  const modes = () => Object.fromEntries(['', 'tracker.db', 'tracker.db-wal', 'tracker.db-shm'].map((f) => [f, (fs.statSync(path.join(dir, f)).mode & 0o777).toString(8)]));
  // It is left open, so what it writes beside the index is there to look at.
  const open = () => spawnSync(process.execPath, ['-e', `import('${path.resolve('src/db.js')}').then(({ setMeta }) => { setMeta('x', '1'); process.kill(process.pid, 'SIGKILL'); })`], { env, stdio: 'ignore' });
  const run = () => { const was = process.umask(0o022); try { assert.equal(open().signal, 'SIGKILL'); } finally { process.umask(was); } };
  const mine = { '': '700', 'tracker.db': '600', 'tracker.db-wal': '600', 'tracker.db-shm': '600' };
  run();
  assert.deepEqual(modes(), mine);
  fs.chmodSync(dir, 0o755);
  for (const f of ['tracker.db', 'tracker.db-wal', 'tracker.db-shm']) fs.chmodSync(path.join(dir, f), 0o644);
  run();
  assert.deepEqual(modes(), mine);
  fs.rmSync(path.dirname(path.dirname(dir)), { recursive: true, force: true });
});

test('a test that names no folder of its own is refused the real index; --help starts nothing', () => {
  const env = { ...process.env, NODE_TEST_CONTEXT: 'child', HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'ct-none-')) };
  delete env.CLAUDE_TRACKER_DIR; delete env.OVERLOOK_TRACKER_DIR;
  const r = spawnSync(process.execPath, ['-e', `import('${path.resolve('src/db.js')}').then((m) => m.db())`], { env, encoding: 'utf8' });
  assert.match(r.stderr, /has to set CLAUDE_TRACKER_DIR/);
  const h = spawnSync(process.execPath, [path.resolve('bin/cli.js'), '--help'], { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(h.status, 0, h.stderr);
  assert.match(h.stdout, /sync.* drive <machine> on\|off/);
  assert.deepEqual(fs.readdirSync(env.HOME), []);
  fs.rmSync(env.HOME, { recursive: true });
});
