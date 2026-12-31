import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

/* What another machine may do here: nothing until the owner says so. The machine is this test, speaking the protocol down a real relay. */

const PORT = 27972;
const CLI = path.resolve('bin/cli.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-drive-'));
const home = path.join(root, 'home'), data = path.join(root, 'data'), log = path.join(root, 'ran.log');
fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
// Before anything of the tracker's is loaded here: its folder is read once.
process.env.CLAUDE_TRACKER_DIR = path.join(root, 'other');
const tool = path.join(root, 'tool');
fs.writeFileSync(tool, `#!/bin/sh\necho "$@" >> '${log}'\n[ "$1" = --priority ] && printf '{"version":1,"projects":{"%s":"%s"},"updated":1,"by":"x"}' "$2" "$3" > "$BOX_PRIORITY_FILE"\necho '{"on":false,"canSet":true}'\n`, { mode: 0o755 });
const env = { ...process.env, HOME: home, CLAUDE_TRACKER_DIR: data, CLAUDE_TRACKER_NOTIFY: '0', NO_COLOR: '1', BOX_HEAVY_BIN: tool, BOX_SPILL_BIN: tool,
  BOX_PRIORITY_FILE: path.join(home, 'priority.json'), BOX_HEAVY_DIR: path.join(home, 'heavy'), BOX_GPU_DIR: path.join(home, 'gpu'), BOX_HEAVY_SLICE: '', TMUX_TMPDIR: root };
for (const k of ['CLAUDE_CONFIG_DIR', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'TMUX']) delete env[k];
const cli = (args, more = {}) => spawnSync(process.execPath, [CLI, ...args], { env: { ...env, ...more }, encoding: 'utf8', timeout: 60_000 });
const ran = () => { try { return fs.readFileSync(log, 'utf8'); } catch { return ''; } };

async function until(what, fn) {
  for (const end = Date.now() + 60_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) { const v = await Promise.resolve().then(fn).catch(() => null); if (v) return v; }
  throw new Error(`timed out waiting for ${what}`);
}

/** Another machine's tracker, as far as this one can tell. */
async function connect(id, name) {
  const child = spawn(process.execPath, [CLI, 'sync', 'serve'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const heard = [], waiting = new Set();
  readline.createInterface({ input: child.stdout }).on('line', (l) => { let m; try { m = JSON.parse(l); } catch { return; } heard.push(m); for (const w of waiting) w(); });
  const say = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
  const hear = (is) => new Promise((resolve) => {
    const look = () => { const i = heard.findIndex(is); if (i < 0) return; waiting.delete(look); resolve(heard.splice(i, 1)[0]); };
    waiting.add(look); look();
  });
  let n = 0;
  say({ t: 'hello', v: 1, id, name, epoch: 'e', ends: {}, console: 5 });
  await hear((m) => m.t === 'want');
  return {
    say, hear,
    do: (op) => { const i = ++n; say({ t: 'ctl', k: 'do', id: i, op }); return hear((m) => m.k === 'done' && m.id === i); },
    box: (msg) => { const i = `b${++n}`; say({ t: 'ctl', id: i, ...msg }); return hear((m) => m.k === 'box-done' && m.id === i); },
    close: () => new Promise((r) => { child.once('close', r); child.stdin.end(); child.kill(); }),
  };
}

let server;
test.before(async () => {
  assert.equal(cli(['sync', 'name', 'here']).status, 0);
  // One it synced with before there was such a setting.
  const d = new DatabaseSync(path.join(data, 'tracker.db'));
  if (d.prepare("SELECT 1 FROM pragma_table_info('sync_machines') WHERE name = 'drives'").get()) d.exec('ALTER TABLE sync_machines DROP COLUMN drives');
  d.exec("INSERT INTO sync_machines (machine_id, name) VALUES ('aaaaaaaaaaaa', 'old-friend')");
  d.close();
  server = spawn(process.execPath, [CLI, 'serve', '--no-tui', '--port', String(PORT)], { env, stdio: 'ignore' });
  await until('it to serve', async () => (await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok);
});
test.after(async () => {
  if (server) await new Promise((r) => { server.once('exit', r); server.kill(); });
  fs.rmSync(root, { recursive: true, force: true });
});

const NOT = /^here is not driven from newcomer: `claude-tracker sync drive newcomer on` there allows it$/;

test('a machine newly synced with can do nothing here, until the owner says it may', { timeout: 120_000 }, async () => {
  const m = await connect('bbbbbbbbbbbb', 'newcomer');
  try {
    m.say({ t: 'ctl', k: 'watch' });
    await m.hear((x) => x.k === 'refused');
    for (const op of [{ op: 'launch', dir: home, prompt: 'x', env: { A: 'b' } }, { op: 'type', sessionId: 's', text: 'x' }, { op: 'screen', sessionId: 's' },
      ...['sessions', 'turns', 'prompts'].map((ask) => ({ op: 'console', ask })), { op: 'console', ask: 'launch', body: { cwd: home, skipPermissions: true } },
      { op: 'console', ask: 'board', what: 'claim', who: { kind: 'owner' }, body: { task: 'x' } }]) {
      const r = await m.do(op);
      assert.equal(r.ok, false, JSON.stringify(op));
      assert.match(r.error, NOT, JSON.stringify(op));
      assert.equal(r.status, 409);
    }
    for (const msg of [{ k: 'prio', project: 'app', tier: 'paused' }, { k: 'next', pid: 1 }, { k: 'lend', set: { on: true } }, { k: 'cleanup', cleanup: 'x', step: 'run' }]) {
      const r = await m.box(msg);
      assert.deepEqual([r.ok, NOT.test(r.error)], [false, true], `${msg.k}: ${r.error}`);
    }
    assert.doesNotMatch(ran(), /priority|run-next|set/, 'nothing was set here');
    // Settling a task between sessions drives nothing: it is asked as ever.
    assert.doesNotMatch((await m.do({ op: 'console', ask: 'board', what: 'claim', who: { kind: 'session', session: 's' }, body: { task: 'x' } })).error, NOT);

    assert.match(cli(['sync']).stdout, /newcomer .*cannot drive this machine/);
    assert.deepEqual((await (await fetch(`http://127.0.0.1:${PORT}/api/overview`)).json()).sync.machines.map((x) => [x.name, x.drives]), [['newcomer', false], ['old-friend', true]]);
    const asked = cli(['sync', 'drive', 'newcomer', 'on'], { CLAUDECODE: '1' });
    assert.equal(asked.status, 1);
    assert.match(asked.stderr, /only the owner/);
    assert.equal(cli(['sync', 'drive', 'newcomer', 'on']).status, 0);
    // It asked to follow the sessions here, and now does, on the same connection.
    await m.hear((x) => x.k === 'sessions');
    assert.deepEqual((await m.do({ op: 'console', ask: 'sessions' })).r, []);
    assert.equal((await m.box({ k: 'prio', project: 'app', tier: 'low' })).ok, true);
    assert.match(ran(), /^--priority app low$/m);

    assert.equal(cli(['slack', 'off']).status, 0);
    assert.match((await m.do({ op: 'launch', dir: home })).error, /slack on/, 'nothing from Slack, with Slack off');
    await m.hear((x) => x.k === 'refused');
    assert.equal((await m.do({ op: 'console', ask: 'sessions' })).ok, true, 'the owner\'s dashboards are not Slack');

    assert.equal(cli(['sync', 'drive', 'newcomer', 'off'], { CLAUDECODE: '1' }).status, 0, 'anyone here may stop it');
    assert.match((await m.do({ op: 'console', ask: 'sessions' })).error, NOT);
  } finally { await m.close(); }
});

test('one synced with before this setting goes on as it did', { timeout: 60_000 }, async () => {
  const m = await connect('aaaaaaaaaaaa', 'old-friend');
  try { assert.equal((await m.do({ op: 'console', ask: 'sessions' })).ok, true); } finally { await m.close(); }
});

test('what a machine asks is taken only in the parts it may say', async () => {
  const { peerOp } = await import('../src/drive.js');
  const started = new Map([['%4', { socket: '/tmp/ours', provider: 'codex' }]]);
  assert.deepEqual(peerOp({ op: 'launch', provider: 'codex', dir: '/w', prompt: 'go', env: { LD_PRELOAD: 'x' }, socket: '/tmp/s', tag: 't', skipPermissions: true, model: 'm' }, started),
    { op: 'launch', provider: 'codex', dir: '/w', prompt: 'go' });
  assert.deepEqual(peerOp({ op: 'early', pane: '%4', socket: '/tmp/theirs', provider: 'x', keys: ['1'], any: true }, started), { op: 'early', pane: '%4', socket: '/tmp/ours', provider: 'codex', keys: ['1'] });
  assert.throws(() => peerOp({ op: 'early', pane: '%5', socket: '/tmp/ours', keys: ['1'] }, started), /not a session started from there/);
  for (const op of ['close', 'marked', 'adopt', 'end', 'input', 'used', undefined]) assert.throws(() => peerOp({ op, socket: '/tmp/s' }, started), /not something/, String(op));
});

test('a machine reached a new way, calling itself one that may drive, may not', async () => {
  const R = await import('../src/replica.js');
  const { reachedBy } = await import('../src/drive.js');
  for (const id of ['cccccccccccc', 'dddddddddddd']) { R.welcome({ id, name: id, epoch: 'e', ends: {} }); R.setDrives(id, true); }
  R.addPeer('me@known', null); R.peerStatus('me@known', { status: 'connected', machineId: 'cccccccccccc' });
  R.addPeer('me@new', null);
  // One this machine has dialed since before there was such a setting, and always found joined already by the other's own dialing: never noted which it is.
  R.welcome({ id: 'eeeeeeeeeeee', name: 'e', epoch: 'e', ends: {} }); R.setDrives('eeeeeeeeeeee', true);
  R.addPeer('me@since-before', null);
  const { db } = await import('../src/db.js');
  db().prepare("UPDATE sync_peers SET added_at = (SELECT value FROM meta WHERE key = 'drives_since') - 1 WHERE target = 'me@since-before'").run();
  const row = (t) => R.listPeers().find((p) => p.target === t);
  reachedBy(row('me@known'), 'cccccccccccc');
  assert.equal(R.mayDrive('cccccccccccc'), true);
  reachedBy(row('me@new'), 'cccccccccccc');
  assert.equal(R.mayDrive('cccccccccccc'), false);
  reachedBy(row('me@known'), 'dddddddddddd');
  assert.equal(R.mayDrive('dddddddddddd'), false);
  assert.equal(R.mayDrive('ffffffffffff'), false);
  reachedBy(row('me@since-before'), 'eeeeeeeeeeee');
  assert.equal(R.mayDrive('eeeeeeeeeeee'), true, 'it goes on as it did');
  assert.equal(row('me@since-before').machine_id, 'eeeeeeeeeeee', 'and is known from now on');
  reachedBy(row('me@since-before'), 'cccccccccccc');
  assert.equal(R.mayDrive('eeeeeeeeeeee'), true);
  // Asked about once: allowed after that, it stays allowed however often it is reached.
  R.setDrives('cccccccccccc', true);
  reachedBy(row('me@new'), 'cccccccccccc');
  assert.equal(R.mayDrive('cccccccccccc'), true);
});
