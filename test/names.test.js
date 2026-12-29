import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

/* The tool under the name it is to take, beside the one it has: a real tracker, in a home of its own. */

const REPO = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-names-'));
const data = path.join(home, 'data');
const port = 47951;
fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
const env = { ...process.env, HOME: home, OVERLOOK_TRACKER_DIR: data, CLAUDE_TRACKER_DIR: path.join(home, 'old-name-loses'), CLAUDE_TRACKER_NOTIFY: '0',
  BOX_HEAVY_DIR: path.join(home, 'heavy'), BOX_PRIORITY_FILE: path.join(home, 'priority.json') };
delete env.CLAUDE_CONFIG_DIR;
// The checkout as it will be called.
const renamed = path.join(home, 'overlook-tracker');
fs.symlinkSync(REPO, renamed);
const cli = (...a) => spawnSync(process.execPath, [path.join(REPO, 'bin', 'cli.js'), ...a], { env, encoding: 'utf8', timeout: 30_000 });

let svc;
test.after(() => { svc?.kill(); fs.rmSync(home, { recursive: true, force: true }); });

const upgrade = (headers) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, path: '/sync', headers: { connection: 'Upgrade', ...headers } });
  r.on('upgrade', (res, s) => { s.destroy(); resolve([res.statusCode, res.headers.upgrade]); });
  r.on('response', (res) => { res.resume(); resolve([res.statusCode, null]); });
  r.on('error', reject);
  r.end();
});

test('a setting given under the new name wins, and a tracker links with a peer of either name', { timeout: 60_000 }, async () => {
  svc = spawn(process.execPath, [path.join(REPO, 'bin', 'cli.js'), 'serve', '--no-tui', '--port', String(port)], { env, stdio: 'ignore' });
  let up = null;
  for (let i = 0; i < 120 && !up; i++) {
    up = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json(), () => null);
    if (!up) await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(up?.app, 'claude-tracker', 'it still says its old name, which older trackers look for');
  assert.ok(!fs.existsSync(env.CLAUDE_TRACKER_DIR), 'nothing was kept where the old name said');
  const { token } = JSON.parse(fs.readFileSync(path.join(data, 'server.json'), 'utf8'));
  for (const n of ['claude-tracker', 'overlook-tracker']) {
    assert.deepEqual(await upgrade({ upgrade: `${n}-sync`, [`x-${n}-token`]: token }), [101, `${n}-sync`]);
    assert.equal((await upgrade({ upgrade: `${n}-sync`, [`x-${n}-token`]: 'x'.repeat(token.length) }))[0], 403);
  }
  assert.equal((await upgrade({ upgrade: 'other-sync', 'x-claude-tracker-token': token }))[0], 403);
});

test('its status line under the new name is its own, and someone else\'s is not', () => {
  const file = path.join(home, '.claude', 'settings.json');
  const line = (command) => fs.writeFileSync(file, JSON.stringify({ statusLine: { type: 'command', command } }));
  line(`node "${renamed}/bin/statusline.js"`);
  assert.equal(cli('statusline', 'uninstall').status, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).statusLine, undefined);
  line('node /opt/other/statusline.js');
  cli('statusline', 'uninstall');
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).statusLine, 'another tool\'s stays');
});

test('a rank set under one name holds under the other, for these two projects only', async () => {
  const { otherName } = await import('../src/names.js');
  assert.deepEqual(['claude-core', 'overlook-core', 'claude-tracker', 'overlook-tracker', 'my-app'].map(otherName),
    ['overlook-core', 'claude-core', 'overlook-tracker', 'claude-tracker', null]);
});
