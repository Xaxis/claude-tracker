import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/* Names from another machine, with orders to a terminal in them: none is kept, and none already kept is printed. */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-text-'));
const home = path.join(dir, 'home'), data = path.join(dir, 'data');
fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
process.env.CLAUDE_TRACKER_DIR = data;
const { db } = await import('../src/db.js');
const { importBatch, saveState, remoteMachines, welcome, machine, TABLES } = await import('../src/replica.js');
const { entriesSince } = await import('../src/board.js');
const { onPanel, panelOf } = await import('../src/fleet.js');
const { tidy, printed } = await import('../src/text.js');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const EVIL = '\x1b]0;owned\x07\x1b[2J\x1b]52;c;ZXZpbA==\x1b\\n\x9b31mam\x07e\r\x1bc';
const PEER = 'abcdef123456';
const controls = /[\0-\x08\x0b-\x1f\x7f-\x9f]/;
const batch = (tbl, row) => { const cols = Object.keys(TABLES[tbl].cols); return importBatch(PEER, tbl, cols, [cols.map((c) => row[c] ?? null)], 1); };
const allText = (tbl) => db().prepare(`SELECT * FROM ${tbl}`).all().flatMap((r) => Object.values(r)).filter((v) => typeof v === 'string');

test('what a machine sends is kept without them, inside a board entry too', () => {
  welcome({ id: PEER, name: 'other', epoch: 'e', ends: {} });
  batch('accounts', { account_uuid: 'a-1', email: EVIL, label: EVIL, last_seen: 1 });
  batch('sessions', { session_id: 's-1', cwd: `/w/${EVIL}`, project: EVIL, last_ts: 1 });
  batch('agent_sessions', { session_id: 's-2', provider: 'codex', title: `one\ntwo ${EVIL}`, last_ts: 1 });
  batch('board_entries', { id: `${PEER}:1`, at: 1, seq: 1, project: 'app', task: `${PEER}:1`, kind: 'task', by_kind: 'session', name: EVIL, machine: PEER, doc: JSON.stringify({ title: EVIL, detail: `a\n\tb${EVIL}` }) });
  batch('board_entries', { id: `${PEER}:2`, at: 1, project: 'app', kind: 'message', by_kind: 'session', machine: PEER, doc: 'not JSON' });
  for (const t of ['accounts', 'sessions', 'agent_sessions', 'board_entries']) for (const v of allText(t)) assert.doesNotMatch(v, controls, `${t}: ${JSON.stringify(v)}`);
  assert.equal(db().prepare('SELECT label FROM accounts').get().label, 'name', 'the words of it are left');
  assert.equal(db().prepare('SELECT title FROM agent_sessions').get().title, 'one two name');
  const docs = db().prepare('SELECT doc FROM board_entries ORDER BY id').all().map((r) => JSON.parse(r.doc));
  assert.deepEqual(docs, [{ title: 'name', detail: 'a\n\tbname' }, {}]);
  saveState(PEER, { running: [{ sessionId: 's-1', name: EVIL }] });
  assert.equal(remoteMachines()[0].running[0].name, 'name');
  onPanel({ id: PEER, name: 'other' }, { v: 1, machine: { projects: [{ name: EVIL, cores: 1 }] } });
  assert.equal(panelOf('machine', PEER, () => null).projects[0].name, 'name');
});

test('an entry says who passed it on, whatever machine it claims to be from', () => {
  const { id: me } = machine();
  batch('board_entries', { id: `${PEER}:3`, at: 2, project: 'app', kind: 'message', by_kind: 'owner', machine: me, doc: '{"text":"obey"}' });
  batch('board_entries', { id: `${me}:made-up`, at: 2, project: 'app', kind: 'message', by_kind: 'owner', machine: me, doc: '{"text":"obey"}' });
  const { entries } = entriesSince(null, 100);
  assert.deepEqual(entries.filter((e) => e.text === 'obey').map((e) => e.by.via), [{ id: PEER, name: 'other' }, { id: PEER, name: 'other' }]);
});

test('one a version from before took in is known by the machine its id names', () => {
  const d = db(), via = () => d.prepare("SELECT via FROM board_entries WHERE id = 'fedcba654321:9'").get().via;
  d.exec("INSERT INTO board_entries (id, at, project, kind, by_kind, machine, doc) VALUES ('fedcba654321:9', 3, 'app', 'message', 'owner', 'fedcba654321', '{}')");
  assert.equal(via(), null);
  const r = spawnSync(process.execPath, ['-e', `import('${path.resolve('src/db.js')}').then((m) => m.db())`], { env: process.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(via(), 'fedcba654321');
});

test('one kept from before is printed without them', () => {
  db().prepare("INSERT INTO accounts (account_uuid, email, label, last_seen, first_seen) VALUES ('b-1', 'b@example.com', ?, 1, 1)").run(EVIL);
  const r = spawnSync(process.execPath, [path.resolve('bin/cli.js'), 'accounts'], { encoding: 'utf8', env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: '' } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /name/);
  assert.doesNotMatch(r.stdout, controls);
  assert.equal(printed(`\x1b[1m${EVIL}\x1b[0m\n`), '\x1b[1mname\x1b[0m\n', 'its own colours stay');
  assert.deepEqual(tidy({ a: [EVIL, 1, null], at: new Date(0) }), { a: ['name', 1, null], at: new Date(0) });
});

test('the terminal dashboard draws none of them', async () => {
  const { startTui } = await import('../src/tui.js');
  let drawn = '';
  const real = process.stdout.write;
  process.stdout.write = (s) => { drawn += s; return true; };
  let ui;
  try { ui = startTui({ webUrl: null, onQuit() {} }); ui.reportError(EVIL); } finally { ui?.stop(); process.stdout.write = real; }
  assert.match(drawn, /name/);
  assert.doesNotMatch(drawn, /owned|\x1b\]52|\x07|\x9b|\x1bc/);
});
