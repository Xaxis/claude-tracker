import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

/* Who the tracker's own web server answers: a real one, in a home of its own. */

const CLI = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'cli.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-guard-'));
const PORT = 27967;
const home = path.join(root, 'home'), data = path.join(home, 'data');
fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
const env = { ...process.env, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (/^(CLAUDE|OVERLOOK|TMUX|BOX)/.test(k)) delete env[k];
Object.assign(env, { HOME: home, CLAUDE_TRACKER_DIR: data, CLAUDE_TRACKER_NOTIFY: '0', TMUX_TMPDIR: root,
  BOX_GPU_DIR: path.join(home, 'gpu'), BOX_HEAVY_DIR: path.join(home, 'heavy'), BOX_GPU_STATE: path.join(home, 'gs'), BOX_PRIORITY_FILE: path.join(home, 'priority.json'),
  BOX_HEAVY_BIN: path.join(home, 'heavy-bin'), BOX_HEAVY_SLICE: '' });
fs.writeFileSync(env.BOX_HEAVY_BIN, `#!/bin/sh\necho "$@" >> '${path.join(home, 'heavy.log')}'\n`, { mode: 0o755 });
const cli = (...a) => spawnSync(process.execPath, [CLI, ...a], { env, encoding: 'utf8' });

let proc;
/** The tracker, once it says it serves. */
const serve = () => new Promise((resolve, reject) => {
  proc = spawn(process.execPath, [CLI, 'serve', '--no-tui', '--port', String(PORT)], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  proc.stdout.on('data', (b) => { out += b; if (out.includes('watching for new usage')) resolve(); });
  proc.once('exit', (code) => reject(new Error(`it ended (${code}) before serving: ${out}`)));
});
const stop = () => new Promise((r) => { if (!proc || proc.exitCode !== null) return r(); proc.once('exit', r); proc.kill(); });
test.before(serve);
test.after(async () => { await stop(); fs.rmSync(root, { recursive: true, force: true }); });

/** A request as given, and the start of its answer: an event stream never ends. */
const ask = (p, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers }, (res) => {
    let text = '';
    const done = () => { resolve({ status: res.statusCode, headers: res.headers, text }); req.destroy(); };
    res.on('data', (c) => { text += c; if (/event-stream/.test(res.headers['content-type'])) done(); });
    res.on('end', done);
  });
  req.on('error', reject);
  req.end(body);
});
const PATHS = ['/', '/app.js', '/api/health', '/api/overview', '/api/live', '/api/accounts.csv', '/events', '/api/director/sessions'];

test('nothing is read under another site\'s name for this address', async () => {
  for (const p of PATHS) {
    for (const host of [`evil.example:${PORT}`, 'evil.example', `127.0.0.1.evil.example:${PORT}`, `localhost.evil.example`, `localhost@evil.example`]) {
      assert.equal((await ask(p, { headers: { host } })).status, 403, `${p} for ${host}`);
    }
  }
  const up = await ask('/sync', { headers: { host: 'evil.example', connection: 'Upgrade', upgrade: 'claude-tracker-sync',
    'x-claude-tracker-token': JSON.parse(fs.readFileSync(path.join(data, 'server.json'), 'utf8')).token } });
  assert.equal(up.status, 403, 'nor linked with');
});

test('this machine\'s own names are answered, through any port a tunnel gave it', async () => {
  for (const host of [`127.0.0.1:${PORT}`, `localhost:${PORT}`, 'LOCALHOST:9000', `[::1]:${PORT}`]) {
    for (const p of PATHS.slice(0, -1)) assert.equal((await ask(p, { headers: { host } })).status, 200, `${p} for ${host}`);
  }
});

const json = { 'content-type': 'application/json' };
const pageToken = async (headers = {}) => /<meta name="tracker-token" content="([^"]*)">/.exec((await ask('/', { headers })).text)?.[1];
const heard = () => { try { return fs.readFileSync(path.join(home, 'heavy.log'), 'utf8'); } catch { return ''; } };

test('a write needs what the page was given, or the owner\'s key: another program here has neither', async () => {
  const token = await pageToken();
  assert.match(token, /^[0-9a-f]{64}$/);
  const write = (p, body, headers) => ask(p, { method: 'POST', headers: { ...json, ...headers }, body: JSON.stringify(body) });
  for (const [p, body] of [['/api/priority', { project: 'app', tier: 'high' }], ['/api/run-next', { pid: 1 }], ['/api/lending', { cores: 1 }], ['/api/plan-price', { account: 'a', usd: 1 }],
    ['/api/cleanup', { id: 'x', step: 'run' }], ['/api/storage/rescan', {}]]) {
    for (const headers of [{}, { 'x-tracker-token': '0'.repeat(64) }, { 'x-tracker-token': '' }, { authorization: 'Bearer nope' }]) {
      const r = await write(p, body, headers);
      assert.equal(r.status, 403, p);
      assert.match(r.text, /reload this page/);
    }
  }
  assert.equal(heard(), '');
  assert.equal((await write('/api/priority', { project: 'app', tier: 'high' }, { 'x-tracker-token': token })).status, 200);
  const owner = { authorization: `Bearer ${fs.readFileSync(path.join(data, 'owner.key'), 'utf8').trim()}` };
  assert.equal((await write('/api/priority', { project: 'app', tier: 'low' }, owner)).status, 200);
  assert.equal((await write('/api/priority', { project: 'app', tier: 'paused' }, { authorization: `Bearer ${fs.readFileSync(path.join(data, 'director.key'), 'utf8').trim()}` })).status, 403, 'never the director\'s');
  assert.match(heard(), /--priority app high\n[\s\S]*--priority app low\n/);
  assert.doesNotMatch(heard(), /paused/);
  await stop(); await serve();
  assert.notEqual(await pageToken(), token, 'each start has its own');
  assert.equal((await write('/api/priority', { project: 'app', tier: 'high' }, { 'x-tracker-token': token })).status, 403);
});

test('no key goes to whoever took the port while the tracker was down', async () => {
  const from = JSON.parse(fs.readFileSync(path.join(data, 'server.json'), 'utf8'));
  const nonce = 'a'.repeat(64), secret = (f) => fs.readFileSync(path.join(data, f), 'utf8').trim();
  assert.match((await ask(`/api/proof?nonce=${nonce}`)).text, /"proof":"[0-9a-f]{64}"/);
  assert.equal((await ask('/api/proof?nonce=x')).status, 400);
  const cli = (...a) => new Promise((r) => {
    const child = spawn(process.execPath, [CLI, ...a], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (b) => { out += b; });
    child.on('close', () => r(out));
  });
  assert.match(await cli('fallback'), /off/, 'the real one is asked as ever');
  await stop();
  // Stopped short of tidying up, as when killed; another then listens in its place, and says what it likes.
  const got = [];
  const impostor = http.createServer((req, res) => { got.push(req.url + JSON.stringify(req.headers)); res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ app: 'claude-tracker', proof: '0'.repeat(64) })); });
  impostor.on('upgrade', (req, socket) => { got.push(req.url + JSON.stringify(req.headers)); socket.end(); });
  await new Promise((r) => impostor.listen(PORT, '127.0.0.1', r));
  try {
    const put = (s) => fs.writeFileSync(path.join(data, 'server.json'), JSON.stringify({ ...s, pid: process.pid }), { mode: 0o600 });
    put(from);
    assert.match(await cli('fallback'), /is not the tracker: no key was sent/);
    assert.match(await cli('sync', 'serve'), /is not the tracker: no key was sent/);
    assert.ok(got.length >= 2);
    for (const g of got) for (const k of [secret('owner.key'), from.token]) assert.ok(!g.includes(k), g);
    // A tracker of before this never said it could prove itself, and is still talked to.
    const { proof, ...before } = from;
    assert.equal(proof, 1);
    put(before);
    await cli('fallback');
    assert.ok(got.some((g) => g.includes(secret('owner.key'))));
  } finally { await new Promise((r) => { impostor.close(r); impostor.closeAllConnections(); }); fs.rmSync(path.join(data, 'server.json'), { force: true }); }
  await serve();
});

test('a proxy\'s name is answered once the owner adds it, for reading only', async () => {
  const host = 'tracker.example';
  assert.equal(cli('hosts', 'add', 'Tracker.example').status, 0);
  assert.match(cli('hosts').stdout, /tracker\.example/);
  assert.equal((await ask('/api/health', { headers: { host } })).status, 200);
  assert.equal((await ask('/api/health', { headers: { host: 'other.example' } })).status, 403);
  assert.equal(await pageToken({ host }), '', 'its page can only read');
  assert.equal((await ask('/api/priority', { method: 'POST', headers: { host, 'content-type': 'application/json' }, body: '{"project":"a","tier":"high"}' })).status, 403);
  assert.equal(cli('hosts', 'remove', 'tracker.example').status, 0);
  assert.equal((await ask('/api/health', { headers: { host } })).status, 403);
  assert.equal(cli('hosts', 'add', 'http://x/').status, 1);
});
