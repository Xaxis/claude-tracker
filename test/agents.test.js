import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A scratch database, and a home of made-up agents' folders, before anything imports the tracker.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-tracker-agents-'));
process.env.CLAUDE_TRACKER_DIR = path.join(TMP, 'data');
process.env.NO_COLOR = '1';
const HOME = path.join(TMP, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
for (const k of ['CODEX_HOME', 'GEMINI_CLI_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_TRACKER_EXTRA_DIRS']) delete process.env[k];

const { db, closeDb } = await import('../src/db.js');

process.on('exit', () => {
  try { closeDb(); fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

const MIN = 60_000;

/* ------------------------------------------------------------------ syncing */

/** One side of a sync link, fed by hand: what it writes is collected, a line each. */
async function linkWith(cursors) {
  const { Duplex } = await import('node:stream');
  const { openLink } = await import('../src/sync.js');
  const out = [];
  const socket = new Duplex({ read() {}, write(chunk, _enc, done) { out.push(...String(chunk).split('\n').filter(Boolean).map((l) => JSON.parse(l))); done(); } });
  const link = openLink({ input: socket, output: socket, serial: (fn) => Promise.resolve().then(fn) });
  socket.push(`${JSON.stringify({ t: 'hello', v: 1, id: 'abcdef654321', name: 'peer', epoch: 'e1', ends: {} })}\n`);
  socket.push(`${JSON.stringify({ t: 'want', cursors })}\n`);
  // Long enough for every batch to be pumped.
  for (let i = 0; i < 50 && !out.some((m) => m.t === 'rows' && m.tbl === 'utilization'); i++) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 100));
  link.close();
  return out.filter((m) => m.t === 'rows');
}

test('a tracker from before other agents is sent none of their rows, and a newer one all of them', async () => {
  const d = db();
  d.prepare(`INSERT INTO agent_calls (call_id, provider, ts, session_id, model, input_tokens, output_tokens, cost_usd, config_dir)
    VALUES ('codex:s1:1', 'codex', ?, 's1', 'gpt-5.1-codex', 1000, 100, 0.01, '/h/.codex')`).run(Date.now());
  d.prepare(`INSERT INTO agent_sessions (session_id, provider, first_ts, last_ts) VALUES ('s1', 'codex', 1, 2)`).run();
  // Something old trackers do want, so the test can tell sending happened at all.
  d.prepare(`INSERT INTO utilization (ts, session_id, limit_type, pct) VALUES (1, 'x', 'five_hour', 10)`).run();
  const R = await import('../src/replica.js');
  const old = Object.fromEntries(Object.keys(R.TABLES).filter((t) => !t.startsWith('agent_')).map((t) => [t, 0]));
  const sentOld = await linkWith(old);
  assert.ok(sentOld.some((m) => m.tbl === 'utilization'), 'the old tracker still gets what it knows');
  assert.deepEqual(sentOld.filter((m) => m.tbl.startsWith('agent_')), [], 'and nothing it would mistake for Claude\'s');

  const all = Object.fromEntries(Object.keys(R.TABLES).map((t) => [t, 0]));
  const sentNew = await linkWith(all);
  const calls = sentNew.find((m) => m.tbl === 'agent_calls');
  assert.ok(calls, 'a newer tracker gets the agents\' calls');
  assert.equal(calls.rows.length, 1);
  assert.ok(sentNew.some((m) => m.tbl === 'agent_sessions'));
  d.exec('DELETE FROM agent_calls; DELETE FROM agent_sessions; DELETE FROM utilization; DELETE FROM sync_dirty');
});

test('agent rows from another machine are priced here and kept to that machine\'s homes', async () => {
  const R = await import('../src/replica.js');
  const other = 'abcdef123456';
  const cols = Object.keys(R.TABLES.agent_calls.cols);
  const row = { call_id: 'codex:s9:1', provider: 'codex', ts: Date.now(), session_id: 's9', model: 'gpt-5.1-codex',
    input_tokens: 1_000_000, cached_tokens: 0, cache_write: 0, output_tokens: 0, reasoning_tokens: 0, context_tokens: 1_000_000,
    config_dir: '/home/them/.codex', account: 'codex:u1' };
  const r = R.importBatch(other, 'agent_calls', cols, [cols.map((c) => row[c])], 1);
  assert.equal(r.stored, 1);
  assert.equal(r.since, null, 'nothing Claude\'s attribution reads');
  const got = db().prepare("SELECT * FROM agent_calls WHERE call_id = 'codex:s9:1'").get();
  assert.equal(got.config_dir, `${other}:/home/them/.codex`);
  assert.ok(got.cost_usd > 0, 'priced by this machine\'s table');
  // The same batch again stores nothing.
  assert.equal(R.importBatch(other, 'agent_calls', cols, [cols.map((c) => row[c])], 1).stored, 0);
  db().exec('DELETE FROM agent_calls');
});
