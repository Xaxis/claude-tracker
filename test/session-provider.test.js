import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fakeSlack } from '../fakes/slack.js';

/*
 * Two providers' sessions driven side by side by one real tracker: Claude Code
 * (the fake terminal UI) and Pal, a made-up agent that does everything its own
 * way (fakes/pal.js) and is known to the tracker only by its `session`
 * (fakes/pal-provider.js). What works for Pal here works through the interface
 * alone.
 */
const REPO = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const FAKES = path.join(REPO, 'fakes');
const skip = spawnSync('tmux', ['-V']).status !== 0 && 'needs tmux';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-session-'));
const sock = path.join(root, 'tmux.sock');
const env0 = { ...process.env };
for (const k of ['TMUX', 'TMUX_PANE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_TRACKER_EXTRA_DIRS']) delete env0[k];
env0.TMUX_TMPDIR = path.join(root, 'tmux-tmp');
fs.mkdirSync(env0.TMUX_TMPDIR);
const tmux = (...args) => spawnSync('tmux', ['-S', sock, ...args], { encoding: 'utf8', env: env0 });
let proc, slack, env, log = '';
process.on('exit', () => { proc?.kill(); tmux('kill-server'); fs.rmSync(root, { recursive: true, force: true }); });
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => process.exit(1));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 20_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err; }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}\n${log}`);
}

const PORT = 27981;
const home = path.join(root, 'box'), data = path.join(home, 'data'), prof = path.join(home, '.claude'), pal = path.join(home, 'pal');
const work = (name) => { const d = path.join(home, 'work', name); fs.mkdirSync(d, { recursive: true }); return d; };
const bin = (name) => path.join(root, 'bin', name);
const uuid = `$('${process.execPath}' -p 'crypto.randomUUID()')`;
const CLAUDE = `'${bin('claude')}' '${path.join(FAKES, 'claude.js')}' '${prof}' "${uuid}" "$PWD"`;

async function call(who, method, p, body) {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/director${p}`, {
    method, headers: { authorization: `Bearer ${fs.readFileSync(path.join(data, `${who}.key`), 'utf8').trim()}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
async function ok(...args) {
  const r = await call(...args);
  assert.equal(r.status, 200, `${args.slice(0, 3).join(' ')}: ${JSON.stringify(r.body)}`);
  return r.body;
}
const event = (what, pred) => until(what, async () => (await ok('director', 'GET', '/events?after=0')).events.find(pred));
const said = (id) => { try { return fs.readFileSync(path.join(pal, 'talks', `${id}.ndjson`), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
const told = (id, who = 'me') => said(id).filter((e) => e.who === who).map((e) => e.what);
const state = async (id) => (await ok('owner', 'GET', `/sessions/${id}`)).state;
const threadOf = async (id) => (await until('its thread', async () => (await ok('owner', 'GET', `/sessions/${id}`)).thread)).match(/\/p(\d+)$/)[1].replace(/(\d{6})$/, '.$1');
const text = (m) => JSON.stringify(m?.blocks ?? []) + (m?.text ?? '');
const inThread = (ts) => slack.posts().filter((p) => p.thread_ts === ts).map(text).join('\n');
const buttons = (m) => m.blocks.filter((b) => b.type === 'actions').flatMap((b) => b.elements);
const t = {};

test.before(async () => {
  if (skip) return;
  for (const d of [path.join(prof, 'projects'), path.join(prof, 'sessions'), data, pal, path.join(root, 'bin')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(prof, 'settings.json'), '{}');
  fs.writeFileSync(path.join(home, '.claude.json'), '{}');
  for (const n of ['claude', 'pal']) fs.symlinkSync(process.execPath, bin(n));
  slack = await fakeSlack();
  fs.writeFileSync(path.join(data, 'slack.json'), JSON.stringify({ botToken: 'xoxb-test', appToken: 'xapp-test', team: 'T1', url: 'https://test.slack.com/', owner: 'U1', channel: 'C1' }), { mode: 0o600 });
  // One of the owner's, there first, on the tmux server the starts then share.
  tmux('new-session', '-d', '-s', 'first', '-x', '120', '-y', '40', '-c', work('first'), 'sh');
  tmux('send-keys', '-t', 'first', '-l', CLAUDE);
  tmux('send-keys', '-t', 'first', 'Enter');
  await until('the fake Claude to register', () => fs.readdirSync(path.join(prof, 'sessions')).length);
  // ssh, as far as a machine to sync with needs it: its command, run here.
  const ssh = path.join(root, 'ssh');
  fs.writeFileSync(ssh, '#!/bin/sh\nwhile [ $# -gt 1 ]; do shift; done\nexec sh -c "$1"\n', { mode: 0o755 });
  env = {
    ...env0, HOME: home, CLAUDE_TRACKER_DIR: data, CLAUDE_TRACKER_NOTIFY: '0', NO_COLOR: '1', CLAUDE_TRACKER_SLACK_API: slack.api, CLAUDE_TRACKER_SSH: ssh,
    CLAUDE_TRACKER_PANES_MS: '250', CLAUDE_TRACKER_LAUNCH: CLAUDE, CLAUDE_TRACKER_DIRECTOR_LAUNCH_S: '8,20',
    PAL_HOME: pal, PAL_LAUNCH: `PAL_HOME='${pal}' '${bin('pal')}' '${path.join(FAKES, 'pal.js')}'`,
    BOX_GPU_DIR: path.join(home, 'box-gpu'), BOX_HEAVY_DIR: path.join(home, 'box-heavy'), BOX_GPU_STATE: path.join(home, 'gpu-state'),
  };
  proc = spawn(process.execPath, ['--import', path.join(FAKES, 'pal-provider.js'), path.join(REPO, 'bin', 'cli.js'), 'serve', '--no-tui', '--port', String(PORT)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [proc.stdout, proc.stderr]) s.on('data', (b) => { log += b; });
  await until('the tracker, its session listed', async () => (await ok('owner', 'GET', '/sessions')).sessions.some((s) => s.tmux === 'first' && s.thread));
});
test.after(async () => {
  if (proc && proc.exitCode === null) { const gone = new Promise((r) => proc.once('exit', r)); proc.kill(); await gone; }
  slack?.close();
});

test('with more than one to start, a start says which: none is taken for granted', { skip, timeout: 60_000 }, async () => {
  for (const who of ['director', 'owner']) {
    const unsaid = await call(who, 'POST', '/sessions', { cwd: work('pal') });
    assert.deepEqual([unsaid.status, unsaid.body.error], [400, 'provider: say which - claude-code, pal']);
    const unknown = await call(who, 'POST', '/sessions', { cwd: work('pal'), provider: 'nobody' });
    assert.deepEqual([unknown.status, unknown.body.error], [400, 'provider: one of claude-code, pal']);
  }
  const never = await call('owner', 'POST', '/sessions', { cwd: work('pal'), provider: 'pal', skipPermissions: true });
  assert.deepEqual([never.status, never.body.error], [400, 'Pal always asks']);
});

test('one is started, told what to do, and heard to finish', { skip, timeout: 60_000 }, async () => {
  const r = await ok('director', 'POST', '/sessions', { cwd: work('pal'), provider: 'pal', name: 'pal-dir', model: 'large', prompt: 'hello', ref: 'job-1' });
  t.id = r.id;
  assert.match(t.id, /^pal-/);
  await event('its turn done', (e) => e.kind === 'turn_done' && e.session === t.id && e.detail.answerPreview === 'you said hello');
  assert.deepEqual(told(t.id), ['hello']);
  const { turns } = await ok('director', 'GET', `/sessions/${t.id}/turns?after=0`);
  assert.deepEqual(turns.map(({ at, ...x }) => x), [{ n: 1, prompt: 'hello', answer: 'you said hello', tools: [{ verb: 'ran', what: 'make' }], done: true }]);
  assert.match((await ok('director', 'GET', `/sessions/${t.id}/screen`)).text, /\(large, ready\)/, 'on the model asked for');
  const again = await ok('director', 'POST', '/sessions', { cwd: work('pal'), provider: 'pal', name: 'pal-dir', prompt: 'hello', ref: 'job-1' });
  assert.equal(again.id, t.id, 'the same start asked for twice is one session');
});

test('several lines go in as one message, and what was left in its box is cleared first', { skip, timeout: 60_000 }, async () => {
  tmux('send-keys', '-t', 'pal-dir', '-l', 'half a thought');
  await until('it in the box', () => tmux('capture-pane', '-p', '-t', 'pal-dir').stdout.includes('| half a thought'));
  assert.deepEqual(await ok('director', 'POST', `/sessions/${t.id}/type`, { text: 'one\ntwo' }), { sent: true, queued: false, cleared: 'half a thought' });
  await until('it read', () => told(t.id).length === 2);
  assert.equal(told(t.id)[1], 'one\ntwo');
});

test('its question is an event with its own choices, and holds what is typed until it is answered', { skip, timeout: 60_000 }, async () => {
  await until('idle', async () => await state(t.id) === 'idle');
  await ok('director', 'POST', `/sessions/${t.id}/type`, { text: 'ask first' });
  const w = await event('the question', (e) => e.kind === 'waiting' && e.session === t.id);
  assert.equal(w.detail.title, 'run "make"?');
  assert.deepEqual(w.detail.choices.map((c) => c.label), ['allow it', 'deny it']);
  assert.equal(await state(t.id), 'waiting');
  assert.deepEqual(await ok('director', 'POST', `/sessions/${t.id}/type`, { text: 'afterwards' }), { held: true });
  // Answered from Slack, by the button that names the choice.
  const ts = await threadOf(t.id);
  const alert = await until('the alert', () => slack.posts().find((p) => p.thread_ts === ts && buttons(p).some((b) => /deny it/.test(b.text?.text))));
  const deny = buttons(alert).find((b) => /deny it/.test(b.text.text));
  slack.push('interactive', { type: 'block_actions', user: { id: 'U1' }, channel: { id: 'C1' }, message: { ts: alert.ts, thread_ts: ts }, actions: [{ action_id: deny.action_id, value: deny.value }] });
  await until('denied, then what was held', () => told(t.id, 'pal').includes('denied') && told(t.id).at(-1) === 'afterwards');
  await until('its answer in the thread', () => inThread(ts).includes('you said afterwards'));
});

test('it is stopped by its own key, not another\'s', { skip, timeout: 60_000 }, async () => {
  await until('idle', async () => await state(t.id) === 'idle');
  await ok('director', 'POST', `/sessions/${t.id}/type`, { text: 'slow work' });
  await until('working', async () => await state(t.id) === 'working');
  const ts = await threadOf(t.id);
  slack.message({ channel: 'C1', user: 'U1', text: ';esc', thread_ts: ts });
  await until('stopped', () => said(t.id).at(-1).who === 'stopped');
  await until('idle', async () => await state(t.id) === 'idle');
  // On a question, that key is an answer to it, and the thread says so.
  await ok('director', 'POST', `/sessions/${t.id}/type`, { text: 'ask again' });
  await until('asking', async () => await state(t.id) === 'waiting');
  await ok('director', 'POST', `/sessions/${t.id}/keys`, { keys: ['ctrl-g'] });
  await until('left', () => said(t.id).at(-1).who === 'stopped' && inThread(ts).includes('the director* chose *Ctrl-g*'));
});

test('only what each can do is offered, and the rest is refused', { skip, timeout: 60_000 }, async () => {
  const menuOf = (ts) => buttons(slack.messages.get(ts)).find((e) => e.type === 'static_select').options.map((o) => JSON.parse(o.value).c);
  const first = (await ok('owner', 'GET', '/sessions')).sessions.find((s) => s.tmux === 'first');
  assert.deepEqual(menuOf(await threadOf(first.id)), ['compact', 'model', 'mode', 'context', 'mute', 'clear']);
  assert.deepEqual(menuOf(await threadOf(t.id)), ['mute']);
  assert.equal(buttons(slack.messages.get(await threadOf(t.id)))[1].text.text, 'Ctrl-g');
  const before = told(t.id).length;
  for (const who of ['director', 'owner']) {
    const r = await call(who, 'POST', `/sessions/${t.id}/command`, { name: 'compact' });
    // The director's own session: the owner may still ask it.
    assert.deepEqual([r.status, r.body.error], [409, 'Pal has no compact']);
  }
  assert.equal(told(t.id).length, before, 'nothing typed');
  fs.writeFileSync(path.join(data, 'director.json'), JSON.stringify({ accounts: { a1: { env: path.join(home, 'a1.env'), profile: path.join(home, 'a1') } } }));
  const acct = await call('director', 'POST', '/sessions', { cwd: work('pal'), provider: 'pal', account: 'a1' });
  fs.unlinkSync(path.join(data, 'director.json'));
  assert.deepEqual([acct.status, acct.body.error], [409, 'account a1: Pal can\'t be started on a set-up account']);
});

test('Slack starts either by name, and the other goes on as it was', { skip, timeout: 60_000 }, async () => {
  slack.message({ channel: 'C1', user: 'U1', text: `new ${work('slack-none')} hi` });
  await until('asked which', () => slack.posts().some((p) => /provider: say which - claude-code, pal/.test(p.text)));
  slack.message({ channel: 'C1', user: 'U1', text: `new pal ${work('slack-pal')} from slack` });
  slack.message({ channel: 'C1', user: 'U1', text: `new claude-code ${work('slack-claude')} from slack` });
  const at = (list, name) => list.find((s) => s.tmux === name);
  const list = await until('both up and answered', async () => {
    const { sessions } = await ok('owner', 'GET', '/sessions');
    return at(sessions, 'slack-pal')?.thread && at(sessions, 'slack-claude')?.thread && sessions;
  });
  const p = at(list, 'slack-pal'), c = at(list, 'slack-claude');
  await until('Pal\'s first message', () => told(p.id).includes('from slack'));
  const claudeThread = await threadOf(c.id);
  await until('Claude\'s answer', () => inThread(claudeThread).includes('echo: from slack'));
  await until('each said to have started', () => ['Started Pal in', 'Started Claude in'].every((w) => [...slack.messages.values()].some((m) => text(m).includes(w))));
  const { turns } = await ok('owner', 'GET', `/sessions/${c.id}/turns?after=0`);
  assert.equal(turns[0].answer, 'echo: from slack', 'each transcript read its own way');
});

test('it is told to quit in its own words, and its going is not a crash', { skip, timeout: 60_000 }, async () => {
  await ok('director', 'POST', `/sessions/${t.id}/stop`);
  await event('its exit', (e) => e.kind === 'exited' && e.session === t.id);
  await until('gone', async () => (await call('owner', 'GET', `/sessions/${t.id}`)).status === 404);
  assert.deepEqual(told(t.id).filter((x) => /quit|exit/.test(x)), [], 'a command, not a message');
  const { sessions } = await ok('owner', 'GET', '/sessions');
  assert.deepEqual(sessions.map((s) => s.tmux).sort(), ['first', 'slack-claude', 'slack-pal'], 'and nothing else with it');
});

test('a synced machine that can\'t be told which provider is not asked: it would start its own', { skip, timeout: 60_000 }, async () => {
  // A tracker from before starts named a provider: it answers the owner, and says here what it is asked.
  const old = path.join(root, 'old-tracker.mjs'), heard = path.join(root, 'heard');
  fs.writeFileSync(old, `import fs from 'node:fs';
const say = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
say({ t: 'hello', v: 1, id: 'abcdef012345', name: 'old', epoch: 'e1', ends: {}, console: 2 });
setInterval(() => say({ t: 'ping' }), 3000);
process.stdin.on('data', (d) => fs.appendFileSync(${JSON.stringify(heard)}, d)).on('end', () => process.exit(0));
`);
  const add = spawnSync(process.execPath, [path.join(REPO, 'bin', 'cli.js'), 'sync', 'add', 'old.example', '--command', `'${process.execPath}' '${old}'`, '--port', String(PORT)], { env, encoding: 'utf8' });
  assert.equal(add.status, 0, add.stdout + add.stderr);
  await until('it connected', async () => (await ok('owner', 'GET', '/machines')).machines.some((m) => m.name === 'old' && m.online));
  const r = await call('owner', 'POST', '/sessions', { machine: 'old', cwd: '~', provider: 'pal' });
  assert.deepEqual([r.status, r.body.error], [409, 'old\'s tracker is too old to be told which provider: update it there']);
  assert.ok(fs.existsSync(heard) && !fs.readFileSync(heard, 'utf8').includes('launch'));
});
