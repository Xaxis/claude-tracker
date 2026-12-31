import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fakeSlack } from '../fakes/slack.js';
import { onServer } from '../src/panes.js';

/*
 * Two tmux servers on one machine number their panes alike. A start's first
 * message, and the session it comes back as, are its own, though a session in
 * the pane of the same number on the other server is up and idle first.
 */
const REPO = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const CLI = path.join(REPO, 'bin', 'cli.js'), FAKE = path.join(REPO, 'fakes', 'claude.js');
const skip = spawnSync('tmux', ['-V']).status !== 0 && 'needs tmux';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-twosrv-'));
const PORT = 27995;
const home = path.join(root, 'home'), data = path.join(home, 'data'), prof = path.join(home, '.claude'), claude = path.join(root, 'bin', 'claude');
for (const d of [path.join(prof, 'projects'), path.join(prof, 'sessions'), data, path.join(root, 'bin'), path.join(root, 'tmux-tmp')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(prof, 'settings.json'), '{}');
fs.writeFileSync(path.join(home, '.claude.json'), '{}');
fs.symlinkSync(process.execPath, claude);
const env0 = { ...process.env, NO_COLOR: '1' };
for (const k of Object.keys(env0)) if (/^(CLAUDE|TMUX|OVERLOOK|BOARD)/.test(k)) delete env0[k];
env0.TMUX_TMPDIR = path.join(root, 'tmux-tmp');
const on = (name) => (...a) => spawnSync('tmux', ['-S', path.join(root, `${name}.sock`), ...a], { encoding: 'utf8', env: env0 });
const ours = on('ours'), other = on('other');
let slack, proc, log = '';
process.on('exit', () => { proc?.kill('SIGKILL'); ours('kill-server'); other('kill-server'); fs.rmSync(root, { recursive: true, force: true }); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 30_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err; }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}\n${log}`);
}
async function serve() {
  proc = spawn(process.execPath, [CLI, 'serve', '--no-tui', '--port', String(PORT)], { stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...env0, HOME: home, CLAUDE_TRACKER_DIR: data, CLAUDE_TRACKER_NOTIFY: '0', CLAUDE_TRACKER_SLACK_API: slack.api, CLAUDE_TRACKER_PANES_MS: '250', CLAUDE_TRACKER_DIRECTOR_LAUNCH_S: '20,60',
    CLAUDE_TRACKER_LAUNCH: `'${claude}' '${FAKE}' '${prof}' "$('${process.execPath}' -p 'crypto.randomUUID()')" "$PWD"`,
    BOX_GPU_DIR: path.join(home, 'gpu'), BOX_HEAVY_DIR: path.join(home, 'heavy'), BOX_GPU_STATE: path.join(home, 'gs'),
  } });
  for (const s of [proc.stdout, proc.stderr]) s.on('data', (b) => { log += b; });
  await until('Slack', async () => (await (await fetch(`http://127.0.0.1:${PORT}/api/slack`)).json()).state === 'connected');
}
const crash = () => new Promise((r) => { proc.once('exit', r); proc.kill('SIGKILL'); });
async function ok(as, method, p, body) {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/director${p}`, { method, headers: { authorization: `Bearer ${fs.readFileSync(path.join(data, `${as}.key`), 'utf8').trim()}` }, body: body && JSON.stringify(body) });
  const b = await r.json();
  assert.equal(r.status, 200, JSON.stringify(b));
  return b;
}
const folder = (name, start) => {
  const d = path.join(home, 'work', name);
  fs.mkdirSync(d, { recursive: true });
  if (start) fs.writeFileSync(path.join(d, '.fake-start'), JSON.stringify(start));
  return d;
};
const told = (id) => {
  const f = fs.readdirSync(path.join(prof, 'projects'), { recursive: true }).find((x) => x.endsWith(`${id}.jsonl`));
  return f ? fs.readFileSync(path.join(prof, 'projects', f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.type === 'user').map((e) => e.message.content) : [];
};
const sessions = async () => (await ok('owner', 'GET', '/sessions')).sessions;

test.before(async () => {
  if (skip) return;
  slack = await fakeSlack();
  fs.writeFileSync(path.join(data, 'slack.json'), JSON.stringify({ botToken: 'xoxb-test', appToken: 'xapp-test', team: 'T1', url: 'https://test.slack.com/', owner: 'U1', channel: 'C1' }), { mode: 0o600 });
  // One session of the owner's, whose server the starts then share; and a server with as many panes, all shells yet.
  ours('new-session', '-d', '-s', 'first', '-c', folder('first'), 'sh');
  ours('send-keys', '-t', 'first', `'${claude}' '${FAKE}' '${prof}' 00000000-1111-2222-3333-444444444444 "$PWD"`, 'Enter');
  for (let i = 0; i < 8; i++) other('new-session', '-d', '-s', `o${i}`, '-c', folder('other'), 'sh');
  await serve();
  await until('the first', async () => (await sessions()).length === 1);
});
test.after(() => { proc?.kill(); slack?.close(); });

let n = 0;
for (const as of ['owner', 'director']) for (const restart of [false, true]) {
  test(`the ${as}'s start${restart ? ', taken up after a restart,' : ''} is told what it was started for, and a session in the same pane of another server is not`, { skip, timeout: 90_000 }, async () => {
    const name = `s${++n}`, decoy = `${String(n).repeat(8)}-aaaa-bbbb-cccc-dddddddddddd`;
    const start = { cwd: folder(name, { after: 6000 }), name, prompt: `only for ${name}`, ref: name };
    let answer = ok(as, 'POST', '/sessions', start).catch((err) => err);
    const pane = await until('its pane', () => ours('list-panes', '-a', '-F', '#{pane_id} #{session_name}').stdout.split('\n').find((l) => l.endsWith(` ${name}`))?.split(' ')[0]);
    await sleep(1000);   // the tracker has noted which pane it is
    if (restart) await crash();
    assert.equal(other('display-message', '-p', '-t', pane, '#{pane_id}').stdout.trim(), pane, 'a pane of that number on the other server');
    other('send-keys', '-t', pane, `'${claude}' '${FAKE}' '${prof}' ${decoy} "$PWD"`, 'Enter');
    if (restart) { await serve(); answer = ok(as, 'POST', '/sessions', start); }
    await until('the other listed, and idle first', async () => {
      const all = await sessions();
      assert.ok(!all.some((s) => s.tmux === name), 'before the start is up');
      return all.find((s) => s.id === decoy)?.state === 'idle';
    });
    const r = await answer;
    const id = await until('the one started', async () => (await sessions()).find((s) => s.tmux === name)?.id);
    assert.notEqual(id, decoy);
    await until('its first message', () => told(id).includes(start.prompt));
    if (r.id) assert.equal(r.id, id);
    assert.equal((await ok(as, 'POST', '/sessions', start)).id, id, 'asked again, it is the one given');
    await sleep(1500);
    assert.deepEqual([told(id), told(decoy)], [[start.prompt], []]);
    assert.equal((await sessions()).find((s) => s.id === decoy).owner, 'owner');
    other('kill-session', '-t', other('display-message', '-p', '-t', pane, '#{session_name}').stdout.trim());
  });
}

test('one server by two paths is one server', () => {
  const link = path.join(root, 'link'), dir = path.join(root, 'tmux-tmp'), sock = path.join(dir, 'x');
  fs.symlinkSync(dir, link);
  fs.writeFileSync(sock, '');
  assert.ok(onServer({ socket: path.join(link, 'x') }, { socket: sock }));
  assert.ok(!onServer({ socket: path.join(link, 'y') }, { socket: sock }));
  assert.ok(onServer({ socket: null }, { socket: sock }) && onServer({ socket: sock }, { socket: null }), 'one not known is not told apart');
});
