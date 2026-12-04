import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/*
 * Every agent's reader, against made-up homes written the way each agent
 * writes them (as researched; no real session is read): what each call costs,
 * that reading again or a fork's copies count nothing twice, who each is
 * credited to, and which running processes are whose sessions.
 */

// A scratch database, a made-up home and a made-up /proc, before anything imports the tracker.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-tracker-providers-'));
process.env.CLAUDE_TRACKER_DIR = path.join(TMP, 'data');
process.env.NO_COLOR = '1';
const HOME = path.join(TMP, 'home');
const PROC = path.join(TMP, 'proc');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.CLAUDE_TRACKER_PROC = PROC;
process.env.CLAUDE_TRACKER_PLATFORM = 'linux';
for (const k of ['CODEX_HOME', 'GEMINI_CLI_HOME', 'QWEN_HOME', 'QWEN_RUNTIME_DIR', 'COPILOT_HOME', 'KIMI_CODE_HOME',
  'GOOSE_PATH_ROOT', 'OPENCODE_DB', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_TRACKER_EXTRA_DIRS']) delete process.env[k];

const { db, closeDb } = await import('../src/db.js');
const A = await import('../src/agents.js');
const { agentCost } = await import('../src/providers/pricing.js');

process.on('exit', () => {
  try { closeDb(); fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

const NOW = Date.now();
const T0 = NOW - 3600e3;
const iso = (ms) => new Date(ms).toISOString();
const write = (rel, text) => {
  const f = path.join(HOME, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  return f;
};
const jsonl = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
const jwt = (claims) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} != ${b}`);

/* --- Codex ----------------------------------------------------------------------- */

const CA = '019ad8f2-6c1e-7a40-9b3e-2f6d1c0a7e51';   // a thread
const CB = '019ad8f2-ffff-7a40-9b3e-2f6d1c0a7e52';   // a fork of it, begun under another account
const CC = '0199a000-0000-7000-8000-000000000001';   // a thread from before usage records
const usage = (i, c, w, o, r) => ({ input_tokens: i, cached_input_tokens: c, cache_write_input_tokens: w, output_tokens: o,
  reasoning_output_tokens: r, total_tokens: i + o });
const ev = (at, type, payload) => ({ timestamp: iso(at), type, payload });
const resetsAt = Math.floor((NOW + 3 * 3600e3) / 1000);

write('.codex/auth.json', JSON.stringify({ auth_mode: 'chatgpt', tokens: {
  id_token: jwt({ email: 'dev@example.com', 'https://api.openai.com/auth': { chatgpt_user_id: 'user-1', chatgpt_account_id: 'acct-1', chatgpt_plan_type: 'plus' } }),
  account_id: 'acct-1' } }));
const metaA = ev(T0, 'session_meta', { id: CA, session_id: CA, timestamp: iso(T0), cwd: '/work/api', cli_version: '0.173.0',
  creator_user_id: 'user-1', creator_account_id: 'acct-1' });
const rec = (at, thread, id, u) => ev(at, 'token_usage_record', { thread_id: thread, session_id: CA, response_id: id, usage: u });
const fileA = write(`.codex/sessions/2026/12/02/rollout-2026-12-02T14-03-11-${CA}.jsonl`, jsonl([
  metaA,
  ev(T0 + 1000, 'turn_context', { model: 'gpt-6.2-sol', cwd: '/work/api' }),
  ev(T0 + 2000, 'event_msg', { type: 'task_started', turn_id: 't1', model_context_window: 475000 }),
  rec(T0 + 3000, CA, 'resp_1', usage(24183, 18944, 0, 912, 640)),
  ev(T0 + 3001, 'event_msg', { type: 'token_count', info: { total_token_usage: usage(24183, 18944, 0, 912, 640),
    last_token_usage: usage(24183, 18944, 0, 912, 640), model_context_window: 475000 },
  rate_limits: { limit_id: 'codex', primary: { used_percent: 13, window_minutes: 300, resets_at: resetsAt },
    secondary: { used_percent: 41, window_minutes: 10080, resets_at: resetsAt + 86400 }, plan_type: 'plus', rate_limit_reached_type: null } }),
  rec(T0 + 4000, CA, 'resp_2', usage(58800, 0, 58624, 2210, 1536)),
  ev(T0 + 5000, 'event_msg', { type: 'task_complete', turn_id: 't1' }),
]));
const fileB = write(`.codex/sessions/2026/12/02/rollout-2026-12-02T15-00-00-${CB}.jsonl`, jsonl([
  ev(T0 + 6000, 'session_meta', { id: CB, session_id: CA, forked_from_id: CA, timestamp: iso(T0 + 6000), cwd: '/work/api',
    cli_version: '0.173.0', creator_user_id: 'user-9', creator_account_id: 'acct-9' }),
  // The parent's lines, copied.
  metaA, ev(T0 + 6001, 'turn_context', { model: 'gpt-6.2-sol', cwd: '/work/api' }),
  rec(T0 + 6002, CA, 'resp_1', usage(24183, 18944, 0, 912, 640)),
  rec(T0 + 6003, CA, 'resp_2', usage(58800, 0, 58624, 2210, 1536)),
  // Its own.
  rec(T0 + 7000, CB, 'resp_3', usage(1000, 0, 0, 100, 0)),
]));
const tc = (at, i, c, o, r, extra = {}) => ev(at, 'event_msg', { type: 'token_count',
  info: { total_token_usage: { input_tokens: i, cached_input_tokens: c, output_tokens: o, reasoning_output_tokens: r, total_tokens: i + o } }, ...extra });
write(`.codex/archived_sessions/rollout-2025-10-01T10-00-00-${CC}.jsonl`, jsonl([
  ev(T0, 'session_meta', { id: CC, timestamp: iso(T0), cwd: '/work/old', cli_version: '0.45.0' }),
  ev(T0 + 1, 'turn_context', { model: 'gpt-5' }),
  tc(T0 + 2, 9000, 4096, 300, 128, { rate_limits: { primary: { used_percent: 5, window_minutes: 299, resets_in_seconds: 15000 } } }),
  tc(T0 + 3, 9000, 4096, 300, 128),                    // the same total again: limits only
  tc(T0 + 4, 20000, 12000, 700, 200),
  ev(T0 + 5, 'event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0,
    reasoning_output_tokens: 0, total_tokens: 272000 } } }),   // the window overflowed: a new baseline
  tc(T0 + 6, 5000, 0, 100, 0),
]));
write('.codex/session_index.jsonl', jsonl([{ id: CA, thread_name: 'Fix the API', updated_at: iso(T0) }]));

/* --- Gemini CLI ---------------------------------------------------------------------- */

const G1 = 'a1b2c3d4-0000-4000-8000-00000000a001';
write('.gemini/settings.json', JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }));
write('.gemini/google_accounts.json', JSON.stringify({ active: 'Dev@Example.com', old: [] }));
write('.gemini/tmp/web/.project_root', '/work/web');
const gm = (id, at, tokens, status) => ({ id, type: 'gemini', timestamp: iso(at), model: 'gemini-3.1-pro-preview', content: '', tokens,
  toolCalls: status ? [{ id: 'c1', name: 'x', status }] : [] });
write(`.gemini/tmp/web/chats/session-2026-12-02T10-00-${G1.slice(0, 8)}.jsonl`, jsonl([
  { sessionId: G1, projectHash: 'abc', startTime: iso(T0), lastUpdated: iso(T0), kind: 'main' },
  { id: 'u1', type: 'user', timestamp: iso(T0 + 1), content: 'hi' },
  gm('m1', T0 + 2, { input: 10000, cached: 4000, output: 500, thoughts: 200, tool: 0 }, 'scheduled'),
  gm('m1', T0 + 2, { input: 10000, cached: 4000, output: 500, thoughts: 200, tool: 0 }, 'success'),   // the same message again
  { $set: { summary: 'Build the page' } },
  gm('m2', T0 + 3, { input: 12000, cached: 10000, output: 300, thoughts: 0, tool: 100 }),
]));
// A subagent it ran, in a folder named for it: its own id, and its answer as a summary.
write(`.gemini/tmp/web/chats/${G1}/x7k2pq.jsonl`, jsonl([
  { sessionId: 'x7k2pq', projectHash: 'abc', startTime: iso(T0 + 4), lastUpdated: iso(T0 + 4), kind: 'subagent' },
  { id: 's1', type: 'gemini', timestamp: iso(T0 + 5), model: 'gemini-3-flash-preview', content: '', tokens: { input: 1000, cached: 0, output: 100, thoughts: 0, tool: 0 } },
  { $set: { summary: '{"response": "Found 18 item(s)."}' } },
]));

/* --- Qwen Code --------------------------------------------------------------------------- */

const Q1 = '8f14e45f-ceea-467a-9575-2a2b3c4d5e6f', Q2 = '9e25f56a-dfeb-478b-a686-3b3c4d5e6f70';
write('.qwen/settings.json', JSON.stringify({ $version: 4, security: { auth: { selectedType: 'openai',
  baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' } } }));
const base = (sid, at, type, extra) => ({ uuid: `${sid}-${at}`, parentUuid: null, sessionId: sid, timestamp: iso(at), type, cwd: '/work/svc', version: '0.29.2', ...extra });
const apiResp = (sid, at, exec, i, o, c, th) => base(sid, at, 'system', { subtype: 'ui_telemetry', systemPayload: { uiEvent: {
  'event.name': 'qwen-code.api_response', 'event.timestamp': iso(at), response_id: `chatcmpl-${exec}`, execution_id: exec, model: 'qwen3.7-max',
  input_token_count: i, output_token_count: o, cached_content_token_count: c, thoughts_token_count: th, total_token_count: i + o, auth_type: 'openai' } } });
const q1Lines = [
  base(Q1, T0, 'user', { executionContext: { modelId: 'coder-model', authType: 'openai', approvalMode: 'default' }, message: { role: 'user', parts: [{ text: 'count' }] } }),
  apiResp(Q1, T0 + 1, 'e1', 15634, 96, 0, 0),
  base(Q1, T0 + 2, 'assistant', { model: 'coder-model', message: { role: 'model', parts: [{ functionCall: { id: 'c', name: 'run_shell_command', args: {} } }] } }),
  base(Q1, T0 + 3, 'tool_result', { message: { role: 'user', parts: [] } }),
  apiResp(Q1, T0 + 4, 'e2', 15872, 212, 15104, 120),
  base(Q1, T0 + 5, 'assistant', { model: 'coder-model', contextWindowSize: 1000000, message: { role: 'model', parts: [{ text: '42' }] } }),
  base(Q1, T0 + 6, 'system', { subtype: 'custom_title', systemPayload: { customTitle: 'Count TODOs', titleSource: 'auto' } }),
];
write(`.qwen/projects/-work-svc/chats/${Q1}.jsonl`, jsonl(q1Lines));
// A /branch of it: the parent's records copied and stamped, then its own call.
write(`.qwen/projects/-work-svc/chats/${Q2}.jsonl`, jsonl([
  ...q1Lines.map((r) => ({ ...r, sessionId: Q2, forkedFrom: { sessionId: Q1, messageUuid: r.uuid } })),
  apiResp(Q2, T0 + 10, 'e3', 1000, 50, 0, 0),
]));
const ledger = (sid, at, exec, i, o, c, th, source = 'main') => ({ schemaVersion: 1, id: `l-${exec}`, executionId: exec, timestamp: iso(at),
  sessionId: sid, model: 'qwen3.7-max', authType: 'openai', source, inputTokens: i, outputTokens: o, cachedTokens: c, thoughtsTokens: th, totalTokens: i + o });
write('.qwen/usage/token-usage-2026-12.jsonl', jsonl([
  ledger(Q1, T0 + 1, 'e1', 15634, 96, 0, 0), ledger(Q1, T0 + 4, 'e2', 15872, 212, 15104, 120),
  ledger(Q2, T0 + 10, 'e3', 1000, 50, 0, 0),
  ledger(Q1, T0 + 7, 'e4', 500, 20, 0, 0, 'title'),   // a side query no session records
]));

/* --- opencode, Copilot CLI and Goose: databases -------------------------------------------- */

function makeDb(rel, sql, rows) {
  const f = path.join(HOME, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const d = new DatabaseSync(f);
  d.exec(sql);
  for (const [q, ...args] of rows) d.prepare(q).run(...args);
  d.close();
  return f;
}
makeDb('.local/share/opencode/opencode.db', `
  CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
  CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);`, [
  ['INSERT INTO session_v2 VALUES (?,?,?,?,?)', 'ses_oc1', '/work/cli', 'Refactor', T0, T0 + 10],
  ['INSERT INTO session_message VALUES (?,?,?,?,?,?)', 'msg_u1', 'ses_oc1', 'user', T0, T0, JSON.stringify({ text: 'go' })],
  ['INSERT INTO session_message VALUES (?,?,?,?,?,?)', 'msg_a1', 'ses_oc1', 'assistant', T0 + 1, T0 + 2, JSON.stringify({
    model: { id: 'claude-sonnet-4-5', providerID: 'anthropic' }, time: { created: T0 + 1 },
    tokens: { input: 2000, output: 300, reasoning: 0, cache: { read: 10000, write: 500 } } })],
  ['INSERT INTO session_message VALUES (?,?,?,?,?,?)', 'msg_a2', 'ses_oc1', 'assistant', T0 + 3, T0 + 4, JSON.stringify({
    model: { id: 'gpt-5.2', providerID: 'openai' }, time: { created: T0 + 3 },
    tokens: { input: 1000, output: 100, reasoning: 50, cache: { read: 0, write: 0 } } })],
]);
write('.copilot/config.json', JSON.stringify({ last_logged_in_user: { host: 'https://github.com', login: 'Octo' } }));
makeDb('.copilot/session-store.db', `
  CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, host_type TEXT, branch TEXT, summary TEXT, created_at TEXT, updated_at TEXT);
  CREATE TABLE assistant_usage_events (id INTEGER PRIMARY KEY, session_id TEXT, turn_index INTEGER, model TEXT, copilot_usage_model TEXT,
    input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER,
    total_nano_aiu INTEGER, duration_ms INTEGER, created_at TEXT);`, [
  ['INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?)', 'cp1', '/work/gh', null, 'cli', 'main', 'Triage issues', iso(T0), iso(T0 + 10)],
  ['INSERT INTO assistant_usage_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', 1, 'cp1', 1, 'gpt-5.2', 'gpt-5.2', 48210, 612, 46890, 1203, 0, 27170850, 2799, iso(T0 + 1)],
  ['INSERT INTO assistant_usage_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', 2, 'cp1', 2, 'gpt-5.2', 'gpt-5.2', 1000, 100, 0, 0, 40, 1, 1, iso(T0 + 2)],
]);
makeDb('.local/share/goose/sessions/sessions.db', `
  CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT, created_at TIMESTAMP, updated_at TIMESTAMP, name TEXT);
  CREATE TABLE usage_ledger (id INTEGER PRIMARY KEY, session_id TEXT, created_timestamp INTEGER, model TEXT, input_tokens INTEGER,
    output_tokens INTEGER, total_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, cost_source TEXT, is_compaction INTEGER);`, [
  ['INSERT INTO sessions VALUES (?,?,?,?,?)', '20261201_4', '/work/goose', '2026-12-01 10:00:00', '2026-12-01 10:05:00', 'Plan the move'],
  ['INSERT INTO usage_ledger VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', 1, '20261201_1', Math.floor(T0 / 1000), 'gpt-5.2', 9e6, 9e5, 0, 0, 0, 50, 'carried_forward', 0],
  ['INSERT INTO usage_ledger VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', 2, '20261201_4', Math.floor(T0 / 1000) + 5, 'gpt-5.2', 24117, 533, 24650, 21980, 1874, 0.02, 'estimated', 0],
]);

/* --- Kimi Code --------------------------------------------------------------------------- */

write('.kimi-code/session_index.jsonl', jsonl([{ sessionId: 'k1', sessionDir: 'sessions/wd_kimi_abc/k1', workDir: '/work/kimi' }]));
write('.kimi-code/sessions/wd_kimi_abc/k1/state.json', JSON.stringify({ title: 'Kimi task' }));
const kmeta = { type: 'metadata', protocol_version: '1.5', min_protocol_version: '1.5', created_at: T0 };
write('.kimi-code/sessions/wd_kimi_abc/k1/agents/main/wire.jsonl', jsonl([kmeta,
  { type: 'usage.record', agentId: 'main', model: 'kimi-k2-turbo-preview', usage: { inputOther: 1834, output: 412, inputCacheRead: 22528, inputCacheCreation: 0 }, usageScope: 'turn', time: T0 + 1 },
  // The same usage on the message: not counted again.
  { type: 'context.append_message', message: { role: 'assistant', usage: { inputOther: 1834, output: 412 } }, time: T0 + 1 },
]));
write('.kimi-code/sessions/wd_kimi_abc/k1/agents/agent-1/wire.jsonl', jsonl([kmeta,
  { type: 'usage.record', agentId: 'agent-1', model: 'kimi-k2-turbo-preview', usage: { inputOther: 100, output: 10, inputCacheCreation: 0 }, usageScope: 'turn', time: T0 + 2 },
]));

/* --- the expectations ---------------------------------------------------------------------- */

const M = 1e6;
const claude = (i, c, w, o) => agentCost('opencode', 'claude-sonnet-4-5', { input_tokens: i, cached_tokens: c, cache_write: w, output_tokens: o });
const EXPECT = {
  // gpt-6.2-sol 2 / 0.10 / 2.50 / 10; one call of the fork's own; gpt-5 1.25 / 0.125 / 10 for the old thread's three.
  codex: { calls: 6, cost: (5239 * 2 + 18944 * 0.1 + 912 * 10) / M + (176 * 2 + 58624 * 2.5 + 2210 * 10) / M + (1000 * 2 + 100 * 10) / M
    + (4904 * 1.25 + 4096 * 0.125 + 300 * 10) / M + (3096 * 1.25 + 7904 * 0.125 + 400 * 10) / M + (5000 * 1.25 + 100 * 10) / M },
  // Gemini 3 Pro 2 / 0.2 / 12, thoughts as output, tool prompts as input; its subagent's Gemini 3 Flash 0.5 / 0.05 / 3.
  gemini: { calls: 3, cost: (6000 * 2 + 4000 * 0.2 + 700 * 12) / M + (2100 * 2 + 10000 * 0.2 + 300 * 12) / M + (1000 * 0.5 + 100 * 3) / M },
  // Qwen3.7 Max 2.5 / 0.5 / 7.5; reasoning inside output; the ledger's side query counted, its copies not.
  qwen: { calls: 4, cost: (15634 * 2.5 + 96 * 7.5) / M + (768 * 2.5 + 15104 * 0.5 + 212 * 7.5) / M + (1000 * 2.5 + 50 * 7.5) / M + (500 * 2.5 + 20 * 7.5) / M },
  opencode: { calls: 2, cost: claude(2000, 10000, 500, 300) + (1000 * 1.75 + 150 * 14) / M },
  // GPT-5.2 1.75 / 0.175 / 14; input counts the cache.
  copilot: { calls: 2, cost: (117 * 1.75 + 46890 * 0.175 + 1203 * 1.75 + 612 * 14) / M + (1000 * 1.75 + 100 * 14) / M },
  goose: { calls: 1, cost: (263 * 1.75 + 21980 * 0.175 + 1874 * 1.75 + 533 * 14) / M },
  // Kimi K2 Turbo 1.15 / 0.15 / 8.
  kimi: { calls: 2, cost: (1834 * 1.15 + 22528 * 0.15 + 412 * 8) / M + (100 * 1.15 + 10 * 8) / M },
};

const byProvider = () => Object.fromEntries(db().prepare('SELECT provider, COUNT(*) n, SUM(cost_usd) c FROM agent_calls GROUP BY provider').all()
  .map((r) => [r.provider, { calls: r.n, cost: r.c }]));

// The fork's creator, seen signed in here before: its own call is credited to it.
test('every agent\'s calls are read and priced once, however often they are read', async () => {
  db().prepare(`INSERT INTO agent_accounts (account, provider, email, first_seen, last_seen) VALUES ('codex:user-9__acct-9', 'codex', 'other@example.com', 1, 1)`).run();
  // The fork's file first, as the watcher may hand it over: its copies of the parent's calls are left to the parent.
  await A.ingestAgents({ paths: [fileB] });
  const r = await A.ingestAgents();
  assert.equal(r.homes, 7, 'a home for each agent');
  const got = byProvider();
  for (const [p, want] of Object.entries(EXPECT)) {
    assert.equal(got[p]?.calls, want.calls, `${p} calls`);
    close(got[p].cost, want.cost, `${p} cost`);
  }
  // Again, from the start: nothing new, nothing changed.
  const again = await A.ingestAgents({ force: true });
  assert.equal(again.calls, 0, 'reading everything again stores nothing');
  assert.deepEqual(byProvider(), got);
});

test('calls are credited to the account their session began under, when it was seen here', () => {
  const acct = (id) => db().prepare('SELECT account FROM agent_calls WHERE call_id = ?').get(id)?.account;
  assert.equal(acct('codex:r:resp_1'), 'codex:user-1__acct-1');
  assert.equal(acct('codex:r:resp_2'), 'codex:user-1__acct-1', 'a fork\'s copy leaves the parent\'s call its own');
  assert.equal(acct('codex:r:resp_3'), 'codex:user-9__acct-9');
  const accounts = db().prepare('SELECT account, email, plan FROM agent_accounts ORDER BY account').all();
  const has = (key) => accounts.find((a) => a.account === key);
  assert.equal(has('codex:user-1__acct-1')?.plan, 'Plus');
  assert.equal(has('codex:user-1__acct-1')?.email, 'dev@example.com');
  assert.ok(has('gemini:dev@example.com'));
  assert.ok(has('qwen:openai@dashscope-intl.aliyuncs.com'));
  assert.ok(has('copilot:github.com/octo'));
  assert.ok(accounts.some((a) => a.account.startsWith('opencode:local@')));
  assert.ok(accounts.some((a) => a.account.startsWith('goose:local@')));
  assert.ok(accounts.some((a) => a.account.startsWith('kimi:local@')));
});

test('sessions carry their folder and title, and limits their windows', () => {
  const s = (id) => db().prepare('SELECT * FROM agent_sessions WHERE session_id = ?').get(id);
  assert.equal(s(CA).title, 'Fix the API');
  assert.equal(s(CA).cwd, '/work/api');
  assert.equal(s(G1).title, 'Build the page', 'a subagent\'s answer is not its parent\'s title');
  assert.equal(s('x7k2pq'), undefined, 'a subagent is part of the session that ran it');
  assert.equal(db().prepare('SELECT session_id FROM agent_calls WHERE call_id = ?').get(`gemini:${G1}:s1`)?.session_id, G1);
  assert.equal(s(G1).cwd, '/work/web');
  assert.equal(s(Q1).title, 'Count TODOs');
  assert.equal(s(Q1).cwd, '/work/svc');
  assert.equal(s('ses_oc1').title, 'Refactor');
  assert.equal(s('cp1').cwd, '/work/gh');
  assert.equal(s('20261201_4').title, 'Plan the move');
  assert.equal(s('k1').title, 'Kimi task');
  assert.equal(s('k1').cwd, '/work/kimi');

  const o = A.agentOverview();
  const codex = o.accounts.find((a) => a.account === 'codex:user-1__acct-1');
  const five = codex.limits.find((l) => l.windowMinutes === 300);
  assert.equal(five.percent, 13);
  assert.equal(five.label, 'Session (5h)');
  assert.equal(five.end, resetsAt * 1000);
  assert.equal(codex.limits.find((l) => l.windowMinutes === 10080).percent, 41);
  assert.equal(codex.available.now, true);
  assert.deepEqual(o.providers.map((p) => p.id).sort(), ['codex', 'copilot', 'gemini', 'goose', 'kimi', 'opencode', 'qwen']);
});

test('a line appended to a session is read on its own, from where reading stopped', async () => {
  fs.appendFileSync(fileA, jsonl([rec(T0 + 8000, CA, 'resp_4', usage(2000, 0, 0, 100, 0))]));
  const r = await A.ingestAgents({ paths: [fileA] });
  assert.equal(r.calls, 1);
  assert.equal(byProvider().codex.calls, EXPECT.codex.calls + 1);
});

/* --- running sessions, from a made-up /proc ------------------------------------------------ */

function proc(pid, { comm, ppid = 1, argv, cwd, fds = [] }) {
  const d = path.join(PROC, String(pid));
  fs.mkdirSync(path.join(d, 'fd'), { recursive: true });
  // State, parent, and the start (in ticks since boot) as field 22.
  fs.writeFileSync(path.join(d, 'stat'), `${pid} (${comm}) S ${ppid} 0 0 0 0 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0`);
  fs.writeFileSync(path.join(d, 'cmdline'), `${argv.join('\0')}\0`);
  if (cwd) fs.symlinkSync(cwd, path.join(d, 'cwd'));
  fds.forEach((f, i) => fs.symlinkSync(f, path.join(d, 'fd', String(10 + i))));
}

test('running agents are found by their processes, each with its session', () => {
  fs.mkdirSync(PROC, { recursive: true });
  fs.writeFileSync(path.join(PROC, 'uptime'), '7200.00 1000.00');
  proc(1001, { comm: 'codex', argv: ['codex'], cwd: '/work/api', fds: [fileA] });
  proc(1002, { comm: 'codex', argv: ['codex', 'login'], cwd: '/work/api' });   // not a session
  // Qwen Code relaunches itself under a supervisor: one session, the child's.
  const qcli = '/usr/lib/node_modules/@qwen-code/qwen-code/cli.js';
  proc(1003, { comm: 'node', argv: ['node', qcli], cwd: '/work/svc' });
  proc(1004, { comm: 'node', ppid: 1003, argv: ['node', '--expose-gc', '--max-old-space-size=4096', qcli], cwd: '/work/svc' });
  write('.qwen/sessions/1004.json', JSON.stringify({ schemaVersion: 1, pid: 1004, sessionId: Q1, cwd: '/work/svc', kind: 'tui' }));
  proc(1005, { comm: 'node', argv: ['node', '/usr/lib/node_modules/@google/gemini-cli/dist/index.js'], cwd: '/work/web' });
  proc(1006, { comm: 'bash', argv: ['bash'], cwd: '/work' });

  const live = A.agentRunning();
  const by = Object.fromEntries(live.map((s) => [s.provider, s]));
  assert.deepEqual(live.map((s) => s.provider).sort(), ['codex', 'gemini', 'qwen']);
  assert.equal(by.codex.sessionId, CA);
  assert.equal(by.codex.status, 'idle', 'its turn completed');
  assert.equal(by.codex.accountKey, 'codex:user-1__acct-1');
  assert.equal(by.codex.modelLabel, 'GPT-6.2 Sol');
  assert.equal(by.codex.name, 'Fix the API');
  assert.equal(by.qwen.sessionId, Q1);
  assert.deepEqual(by.qwen.pids, [1003, 1004]);
  assert.equal(by.qwen.context.tokens, 15872, 'the session\'s own last prompt, not a side query\'s');
  assert.equal(by.gemini.sessionId, G1);
  assert.equal(by.gemini.modelLabel, 'Gemini 3.1 Pro', 'its own model, not its subagent\'s that answered last');
  assert.equal(by.gemini.cwd, '/work/web');

  const sampler = A.agentSessionsForSampler();
  assert.ok(sampler.some((s) => s.pid === 1001 && s.name.includes('Codex')));
});

test('an agent\'s window crossing 80% is announced once, after a first run that only records', async () => {
  const N = await import('../src/notify.js');
  const sent = [];
  N.onSend((title) => sent.push(title));
  assert.deepEqual(N.notifyAgents(A.agentOverview()), [], 'the first run records what is already true');
  // Codex reports the five-hour window at 85%.
  db().prepare(`INSERT INTO agent_limits (ts, session_id, provider, account, limit_type, window_minutes, pct, resets_at, status, config_dir)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(Date.now(), CA, 'codex', 'codex:user-1__acct-1', 'codex:300', 300, 85, resetsAt * 1000, 'reading', path.join(HOME, '.codex'));
  A.agentsChanged();
  const out = N.notifyAgents(A.agentOverview());
  assert.deepEqual(out.map((o) => o.title), ['Codex Session (5h) at 85%']);
  assert.deepEqual(N.notifyAgents(A.agentOverview()), [], 'and only once');
  assert.deepEqual(sent, ['Codex Session (5h) at 85%'], 'to every place alerts go');
});
