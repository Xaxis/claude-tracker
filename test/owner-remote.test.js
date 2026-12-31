import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fakeSlack } from '../fakes/slack.js';

/*
 * The owner's console across machines: two real trackers synced as `sync add`
 * links them. The hub has Slack (a fake), so its bridge follows the other's
 * sessions, and the owner's key is used there. The peer runs Claude Code (the
 * fake terminal UI) in real tmux panes on a tmux server of its own. A third
 * "machine" is a stand-in for a tracker from before the console, saying hello
 * and nothing more.
 */
const REPO = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const CLI = path.join(REPO, 'bin', 'cli.js');
const FAKE = path.join(REPO, 'fakes', 'claude.js');
const hasTmux = spawnSync('tmux', ['-V']).status === 0;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-remote-'));
const sock = path.join(root, 'tmux.sock');
const fakeSsh = path.join(root, 'ssh');
fs.writeFileSync(fakeSsh, '#!/bin/sh\nwhile [ $# -gt 1 ]; do shift; done\nexec sh -c "$1"\n', { mode: 0o755 });
const env0 = { ...process.env };
for (const k of ['TMUX', 'TMUX_PANE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_TRACKER_EXTRA_DIRS']) delete env0[k];
// Even a tmux server named by no socket is this test's own.
env0.TMUX_TMPDIR = path.join(root, 'tmux-tmp');
fs.mkdirSync(env0.TMUX_TMPDIR);
const tmux = (...args) => spawnSync('tmux', ['-S', sock, ...args], { encoding: 'utf8', env: env0 });
process.on('exit', () => { tmux('kill-server'); fs.rmSync(root, { recursive: true, force: true }); });
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => process.exit(1));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 30_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err; }
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

// Named claude, as tmux sees Claude Code, so a first question can be answered in its pane.
fs.mkdirSync(path.join(root, 'bin'));
fs.symlinkSync(process.execPath, path.join(root, 'bin', 'claude'));
// What it is asked for the efforts it takes.
fs.mkdirSync(path.join(root, 'path'));
fs.writeFileSync(path.join(root, 'path', 'claude'), '#!/bin/sh\necho "  --effort <level>  Effort level (low, high)"\n', { mode: 0o755 });

let slack;
function machine(name, port) {
  const home = path.join(root, name);
  const data = path.join(home, 'data');
  const prof = path.join(home, '.claude');
  for (const d of [path.join(prof, 'projects'), path.join(prof, 'sessions'), data]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(prof, 'settings.json'), '{}');
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: `${name}-acct`, emailAddress: `${name}@example.com` } }));
  // What a start runs on this machine: the fake, in this machine's own profile, a new session id each time.
  const launch = `'${path.join(root, 'bin', 'claude')}' '${FAKE}' "\${CLAUDE_CONFIG_DIR:-${prof}}" "$('${process.execPath}' -p 'crypto.randomUUID()')" "$PWD"`;
  const env = {
    ...env0, PATH: `${path.join(root, 'path')}:${env0.PATH}`, HOME: home, CLAUDE_TRACKER_DIR: data, CLAUDE_TRACKER_NOTIFY: '0', SYNC_OWNER_ASKED: '1', NO_COLOR: '1', CLAUDE_TRACKER_SSH: fakeSsh,
    CLAUDE_TRACKER_SLACK_API: slack.api, CLAUDE_TRACKER_PANES_MS: '250', CLAUDE_TRACKER_LAUNCH: launch, CLAUDE_TRACKER_DIRECTOR_LAUNCH_S: '8,20',
    BOX_GPU_DIR: path.join(home, 'box-gpu'), BOX_HEAVY_DIR: path.join(home, 'box-heavy'), BOX_GPU_STATE: path.join(home, 'gpu-state'),
  };
  const key = (k) => fs.readFileSync(path.join(data, `${k}.key`), 'utf8').trim();
  return {
    name, port, home, data, prof,
    cli: (...args) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 60_000 }),
    relay: `CLAUDE_TRACKER_DIR='${data}' '${process.execPath}' '${CLI}' sync serve`,
    start() {
      this.proc = spawn(process.execPath, [CLI, 'serve', '--no-tui', '--port', String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      this.log = '';
      this.proc.stdout.on('data', (b) => { this.log += b; });
      this.proc.stderr.on('data', (b) => { this.log += b; });
    },
    stop() { return new Promise((r) => { if (!this.proc || this.proc.exitCode !== null) return r(); this.proc.once('exit', r); this.proc.kill(); }); },
    async api(method, p, body, as = 'owner') {
      const res = await fetch(`http://127.0.0.1:${port}/api/director${p}`, {
        method, headers: { authorization: `Bearer ${key(as)}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json() };
    },
    async ok(method, p, body) {
      const r = await this.api(method, p, body);
      assert.equal(r.status, 200, `${name}: ${method} ${p}: ${JSON.stringify(r.body)}`);
      return r.body;
    },
    /** Claude, as a person would start it here: typed into a shell in a new tmux session. */
    claude(tmuxName, sessionId) {
      const cwd = path.join(home, 'work', tmuxName);
      fs.mkdirSync(cwd, { recursive: true });
      tmux('new-session', '-d', '-s', tmuxName, '-x', '120', '-y', '40', '-c', cwd, 'sh');
      tmux('send-keys', '-t', tmuxName, '-l', `PS1='$ ' exec 2>/dev/null; '${process.execPath}' '${FAKE}' '${prof}' ${sessionId} '${cwd}'`);
      tmux('send-keys', '-t', tmuxName, 'Enter');
      return { cwd, transcript: transcriptOf(prof, cwd, sessionId) };
    },
  };
}

const transcriptOf = (prof, cwd, id) => path.join(prof, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`);
const said = (file) => { try { return fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
const prompts = (file) => said(file).filter((e) => e.type === 'user' && e.origin?.kind === 'human').map((e) => e.message.content);
const replies = (file) => said(file).filter((e) => e.type === 'assistant').flatMap((e) => e.message.content.filter((b) => b.type === 'text').map((b) => b.text));
const blocksText = (m) => JSON.stringify(m?.blocks ?? []);
const threadTs = (link) => link.match(/\/p(\d+)$/)[1].replace(/(\d{6})$/, '.$1');
const inThread = (ts) => slack.posts().filter((p) => p.thread_ts === ts);

const BETA = 'bbbbbbbb-1111-2222-3333-444444444444';
const t = {};
let hub, peer;

test.before(async () => {
  slack = await fakeSlack();
  hub = machine('hub', 27973);
  peer = machine('peer', 27974);
});
test.after(async () => {
  await Promise.all([hub, peer].map((m) => m?.stop()));
  tmux('kill-server');
  slack?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('the owner lists a synced machine\'s sessions beside these, each saying where it runs; the director sees only its own', { skip: !hasTmux && 'needs tmux', timeout: 90_000 }, async () => {
  fs.writeFileSync(path.join(hub.data, 'slack.json'), JSON.stringify({ botToken: 'xoxb-test', appToken: 'xapp-test', team: 'T1', url: 'https://test.slack.com/', owner: 'U1', channel: 'C1' }), { mode: 0o600 });
  t.beta = peer.claude('beta', BETA);
  await until('the fake Claude to register on the peer', () => fs.readdirSync(path.join(peer.prof, 'sessions')).length);
  for (const m of [hub, peer]) { assert.equal(m.cli('sync', 'name', m.name).status, 0); m.start(); }
  for (const m of [hub, peer]) await until(`${m.name} to serve`, async () => (await fetch(`http://127.0.0.1:${m.port}/api/health`)).ok);
  const add = peer.cli('sync', 'add', 'hub.example', '--command', hub.relay, '--port', String(peer.port));
  assert.equal(add.status, 0, add.stdout + add.stderr);
  // Each may drive the other, as their owner has it.
  for (const [m, o] of [[hub, peer], [peer, hub]]) await until(`${m.name} to let ${o.name} drive it`, () => m.cli('sync', 'drive', o.name, 'on').status === 0);

  const all = await until('beta listed on the hub, with its thread there', async () => {
    const r = await hub.ok('GET', '/sessions');
    return r.sessions.find((s) => s.id === BETA && s.thread) && r;
  });
  const b = all.sessions.find((s) => s.id === BETA);
  const [me, other] = all.machines;
  const here = all.sessions.filter((s) => s.machine.here).length;
  assert.deepEqual([me.name, me.here, me.online, me.sessions, me.shares], ['hub', true, true, here, true]);
  assert.deepEqual([other.name, other.here, other.online, other.sessions, other.shares], ['peer', false, true, 1, true]);
  t.peerId = other.id;
  // The machines on their own, for the owner alone.
  const machines = await hub.ok('GET', '/machines');
  assert.deepEqual(machines, { machines: all.machines });
  assert.deepEqual(Object.keys(machines.machines[1]).sort(), ['here', 'id', 'name', 'online', 'sessions', 'shares']);
  assert.equal((await hub.api('GET', '/machines', null, 'director')).status, 403);
  assert.deepEqual(b.machine, { id: other.id, name: 'peer', here: false });
  assert.deepEqual([b.name, b.tmux, b.cwd, b.state, b.owner, b.controllable, b.waiting], ['beta', 'beta', t.beta.cwd, 'idle', 'owner', true, null]);
  // Its pane is in that machine's tmux: nothing here to attach to, though here the two share one.
  assert.deepEqual([b.socket, b.pane], [null, null]);
  for (const s of all.sessions.filter((x) => x.machine.here)) assert.match(`${s.socket} ${s.pane}`, /^\/\S+ %\d+$/, JSON.stringify(s));
  assert.equal(typeof b.startedAt, 'number');
  assert.match(b.thread, /^https:\/\/test\.slack\.com\/archives\/C1\/p\d+$/, 'its thread is here, through the hub\'s Slack');
  t.thread = threadTs(b.thread);
  assert.deepEqual(await hub.ok('GET', `/sessions/${BETA}`), b, 'one, as the list has it');
  // The director's key: this machine's sessions only, as before.
  const dir = await hub.api('GET', '/sessions', null, 'director');
  assert.equal(dir.status, 200);
  assert.ok(!dir.body.sessions.some((s) => s.id === BETA));
  assert.equal(dir.body.machines, undefined);
  assert.equal((await hub.api('GET', `/sessions/${BETA}`, null, 'director')).status, 404);
  assert.equal((await hub.api('GET', `/sessions/${BETA}/screen`, null, 'director')).status, 404);
});

test('its screen as drawn, typed into through its thread here, and its turns read on its own machine', { skip: !hasTmux, timeout: 60_000 }, async () => {
  const s = await until('the dim placeholder', async () => { const x = await hub.ok('GET', `/sessions/${BETA}/screen?ansi=1`); return /\x1b\[[0-9;]*2m/.test(x.ansi) && x; });
  assert.ok(!s.text.includes('\x1b'));
  assert.match(s.text, /fake · idle/);
  assert.equal((await hub.ok('GET', `/sessions/${BETA}/screen`)).ansi, undefined);

  assert.deepEqual(await hub.ok('POST', `/sessions/${BETA}/type`, { text: 'hello from the hub' }), { sent: true, queued: false });
  await until('it typed, on the peer', () => prompts(t.beta.transcript).includes('hello from the hub'));
  await until('its thread here to show it as the owner\'s', () => /you, in Overlook\* typed:.*hello from the hub/.test(inThread(t.thread).map(blocksText).join('\n')));
  const turns = await until('the turn done', async () => { const x = await hub.ok('GET', `/sessions/${BETA}/turns?after=0`); return x.turns[0]?.done && x; });
  assert.equal(turns.next, 1);
  assert.deepEqual({ ...turns.turns[0], at: null }, { n: 1, at: null, prompt: 'hello from the hub', answer: 'echo: hello from the hub', tools: [{ verb: 'ran', what: 'echo hi' }], done: true });
  assert.deepEqual((await hub.ok('GET', `/sessions/${BETA}/turns?after=1`)).turns, []);
});

test('keys at its keyboard, a choice on its prompt, a command, and no handing it to this machine\'s director', { skip: !hasTmux, timeout: 60_000 }, async () => {
  assert.deepEqual(await hub.ok('POST', `/sessions/${BETA}/input`, { seq: [{ text: 'at the' }, { text: ' keyboard;' }, { keys: ['enter'] }] }), { ok: true });
  await until('it typed, as at its keyboard', () => prompts(t.beta.transcript).includes('at the keyboard;'));
  const bad = await hub.api('POST', `/sessions/${BETA}/input`, { seq: [{ keys: ['ctrl-c'] }] });
  assert.equal(bad.status, 400);
  assert.equal((await hub.api('POST', `/sessions/${BETA}/input`, { seq: [{ text: 'x' }] }, 'director')).status, 403);

  await until('idle', async () => (await hub.ok('GET', `/sessions/${BETA}`)).state === 'idle');
  await hub.ok('POST', `/sessions/${BETA}/type`, { text: 'ASK to run ls over there' });
  const w = await until('it asks', async () => { const x = await hub.ok('GET', `/sessions/${BETA}`); return x.state === 'waiting' && x; });
  assert.deepEqual(w.waiting.choices, [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }]);
  await hub.ok('POST', `/sessions/${BETA}/keys`, { choice: 1 });
  await until('approved, on the peer', () => replies(t.beta.transcript).includes('approved'));
  await until('the choice in its thread', () => /you, in Overlook\* chose \*1\. Yes\*/.test(inThread(t.thread).map(blocksText).join('\n')));
  await until('idle', async () => (await hub.ok('GET', `/sessions/${BETA}`)).state === 'idle');
  await hub.ok('POST', `/sessions/${BETA}/command`, { name: 'compact' });
  await until('/compact run, on the peer', () => said(t.beta.transcript).some((e) => e.type === 'user' && /<command-name>\/compact</.test(e.message?.content ?? '')));
  const hand = await hub.api('POST', `/sessions/${BETA}/hand`, { to: 'director' });
  assert.equal(hand.status, 409);
  assert.match(hand.body.error, /the director works only on this machine's sessions/);
  assert.equal((await hub.api('POST', '/sessions/nope/input', { seq: [{ text: 'x' }] })).status, 404);
});

test('one outside tmux is listed for the owner to follow but never driven; the director doesn\'t see it', { skip: !hasTmux, timeout: 60_000 }, async () => {
  const OUT = 'cccccccc-1111-2222-3333-444444444444';
  const cwd = path.join(peer.home, 'work', 'outside');
  fs.mkdirSync(cwd, { recursive: true });
  // A terminal of its own, as a Mac's Terminal gives it, and no tmux anywhere.
  const run = spawn('script', ['-qfec', `'${process.execPath}' '${FAKE}' '${peer.prof}' ${OUT} '${cwd}'`, '/dev/null'], { env: { ...env0, HOME: peer.home }, stdio: ['pipe', 'ignore', 'ignore'], detached: true });
  try {
    const o = await until('it listed on the hub, with whose it is', async () => (await hub.ok('GET', '/sessions')).sessions.find((s) => s.id === OUT && s.account));
    assert.deepEqual([o.tmux, o.cwd, o.controllable, o.owner, o.machine.name, o.socket, o.pane], [null, cwd, false, 'owner', 'peer', null, null]);
    assert.equal((await hub.ok('GET', '/machines')).machines.find((m) => m.name === 'peer').sessions, 2);
    assert.deepEqual(await hub.ok('GET', `/sessions/${OUT}`), o, 'one, as the list has it');
    assert.deepEqual(await hub.ok('GET', `/sessions/${OUT}/turns`), { turns: [], next: 0 });

    // No terminal to read: its screen is its last turns, as the terminal showed them, made on the hub from the peer's turns.
    assert.deepEqual(await hub.ok('GET', `/sessions/${OUT}/screen?ansi=1`), { text: '(nothing asked yet)', ansi: null, choices: [], from: 'transcript' });
    const turned = (n) => until(`turn ${n} answered`, async () => (await hub.ok('GET', `/sessions/${OUT}/turns`)).turns[n - 1]?.answer);
    run.stdin.write('STEPS go\r');
    await turned(1);
    const one = await hub.ok('GET', `/sessions/${OUT}/screen`);
    assert.deepEqual(one, { text: ['> STEPS go', '', '⏺ ran ls', '⏺ ran grep -n bug src/x.js', '⏺ ran npm test', '⏺ edited src/x.js', '⏺ All done.'].join('\n'),
      choices: [], from: 'transcript' }, one.text);
    const long = `${'a long line of words '.repeat(10)}end`;
    run.stdin.write(`${long}\r`);
    run.stdin.write('third\r');
    await turned(3);
    const screen = (await hub.ok('GET', `/sessions/${OUT}/screen`)).text.split('\n');
    assert.ok(!screen.includes('> STEPS go'), 'only its last two turns');
    assert.equal(screen[0], '> a long line of words a long line of words a long line of words a long line of');
    assert.equal(screen[1], '  words a long line of words a long line of words a long line of words a long');
    assert.ok(screen.every((l) => l.length <= 80), screen.join('\n'));
    assert.deepEqual(screen.slice(-5), ['', '> third', '', '⏺ ran echo hi', '⏺ echo: third'], 'the newest at the foot');
    // On its own machine, the same, made there.
    assert.equal((await peer.ok('GET', `/sessions/${OUT}/screen`)).text, screen.join('\n'));
    assert.equal((await peer.api('GET', `/sessions/${OUT}/screen`, null, 'director')).status, 404);

    for (const [method, op, body] of [['POST', 'type', { text: 'x' }], ['POST', 'input', { seq: [{ text: 'x' }] }], ['POST', 'keys', { keys: ['enter'] }], ['POST', 'command', { name: 'compact' }], ['POST', 'stop']]) {
      const r = await hub.api(method, `/sessions/${OUT}/${op}`, body);
      assert.equal(r.status, 409, `${op}: ${JSON.stringify(r.body)}`);
      assert.match(r.body.error, /outside tmux/);
    }
    // On its own machine: the owner's key follows it, the director's doesn't see it.
    assert.ok((await peer.ok('GET', '/sessions')).sessions.some((s) => s.id === OUT));
    assert.ok(!(await peer.api('GET', '/sessions', null, 'director')).body.sessions.some((s) => s.id === OUT));
    assert.equal((await peer.api('GET', `/sessions/${OUT}/turns`, null, 'director')).status, 404);
    const typed = await peer.api('POST', `/sessions/${OUT}/type`, { text: 'x' });
    assert.equal(typed.status, 409);
    assert.match(typed.body.error, /outside tmux/);
  } finally {
    try { process.kill(-run.pid, 'SIGKILL'); } catch { /* gone */ }
  }
  await until('it gone from the list', async () => !(await hub.ok('GET', '/sessions')).sessions.some((s) => s.id === OUT));
});

test('what the owner typed on the synced machine, read from its transcripts a pass at a time, for the owner\'s key alone', { skip: !hasTmux, timeout: 60_000 }, async () => {
  const first = await hub.ok('POST', '/prompts', { machine: 'peer', since: 0 });
  assert.equal(first.machine.name, 'peer');
  assert.equal(first.home, peer.home);
  assert.equal(first.behind, 0);
  const lines = first.lines.map((l) => JSON.parse(l));
  const typed = lines.filter((l) => l.type === 'user' && typeof l.message.content === 'string').map((l) => l.message.content);
  assert.ok(typed.includes('hello from the hub'), JSON.stringify(typed));
  assert.ok(typed.includes('at the keyboard;'));
  const one = lines.find((l) => l.message?.content === 'hello from the hub');
  assert.deepEqual([one.sessionId, one.cwd, one.origin], [BETA, t.beta.cwd, { kind: 'human' }]);
  assert.ok(!lines.some((l) => l.type === 'assistant'), 'nothing Claude said travels');
  const file = Object.keys(first.cursor).find((f) => f.endsWith(`${BETA}.jsonl`));
  assert.equal(first.cursor[file].offset, fs.statSync(t.beta.transcript).size);

  // From where it left off: only what is new.
  assert.deepEqual((await hub.ok('POST', '/prompts', { machine: 'peer', cursor: first.cursor })).lines, []);
  await until('idle', async () => (await hub.ok('GET', `/sessions/${BETA}`)).state === 'idle');
  await hub.ok('POST', `/sessions/${BETA}/type`, { text: 'one more thing' });
  const more = await until('the new prompt read', async () => {
    const r = await hub.ok('POST', '/prompts', { machine: 'peer', cursor: first.cursor });
    return r.lines.some((l) => JSON.parse(l).message?.content === 'one more thing') && r;
  });
  assert.equal(more.lines.filter((l) => JSON.parse(l).type === 'user').length, 1);
  // A first look back skips what last changed before it.
  assert.deepEqual((await hub.ok('POST', '/prompts', { machine: 'peer', since: Date.now() + 60_000 })).lines, []);

  assert.equal((await hub.api('POST', '/prompts', { machine: 'peer' }, 'director')).status, 403);
  assert.equal((await hub.api('POST', '/prompts', { machine: 'peer', cursor: [] })).status, 400);
  assert.equal((await hub.api('POST', '/prompts', { machine: 'nowhere' })).status, 400);
});

test('a start on the synced machine: in its own folder and profile, its first message typed, a first question answered through /launches', { skip: !hasTmux, timeout: 120_000 }, async () => {
  fs.mkdirSync(path.join(peer.home, 'work', 'gamma'), { recursive: true });
  const r = await hub.ok('POST', '/sessions', { machine: 'peer', cwd: '~/work/gamma', name: 'gamma-remote', prompt: 'hello over there' });
  assert.match(r.id ?? '', /^[0-9a-f-]{36}$/, JSON.stringify(r));
  assert.equal(r.cwd, path.join(peer.home, 'work', 'gamma'), 'its ~, not the hub\'s');
  assert.equal(r.tmux, 'gamma-remote');
  assert.match(r.pane, new RegExp(`^${t.peerId}/%\\d+$`));
  assert.deepEqual(r.machine, { id: t.peerId, name: 'peer', here: false });
  const transcript = transcriptOf(peer.prof, r.cwd, r.id);
  await until('its first message, on the peer', () => prompts(transcript).includes('hello over there'));
  assert.equal(tmux('has-session', '-t', '=gamma-remote').status, 0, 'on the peer\'s own tmux server');
  const listed = await until('it listed', async () => (await hub.ok('GET', '/sessions')).sessions.find((s) => s.id === r.id));
  assert.equal(listed.machine.name, 'peer');
  await until('idle', async () => (await hub.ok('GET', `/sessions/${r.id}`)).state === 'idle');
  await hub.ok('POST', `/sessions/${r.id}/stop`);
  await until('it ended', async () => (await hub.api('GET', `/sessions/${r.id}`)).status === 404);

  // Claude asks before it starts: the owner answers, through the hub.
  const folder = (name) => { const d = path.join(peer.home, 'work', name); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, '.fake-start'), JSON.stringify({ then: 'ask' })); return d; };
  const a = await hub.ok('POST', '/sessions', { machine: t.peerId, cwd: folder('kappa'), name: 'kappa-remote' });
  assert.equal(a.id, null, JSON.stringify(a));
  assert.match(a.asks.text, /Is this a project you trust\?/);
  assert.deepEqual(a.asks.choices.map((c) => c.label), ['Yes, I trust this folder', 'No, exit']);
  const pane = encodeURIComponent(a.pane);
  assert.equal((await hub.api('GET', `/launches/${pane}`, null, 'director')).status, 403);
  assert.equal((await hub.api('GET', `/launches/${encodeURIComponent(`${t.peerId}/%999`)}`)).status, 404);
  const asking = await hub.ok('GET', `/launches/${pane}`);
  assert.deepEqual([asking.state, asking.machine.name], ['asking', 'peer']);
  const k = await hub.ok('POST', `/launches/${pane}/keys`, { choice: 1 });
  // Up as the choice is answered, or soon after.
  const up = k.state === 'up' ? k : await until('kappa up', async () => { const x = await hub.ok('GET', `/launches/${pane}`); return x.state === 'up' && x; });
  assert.equal(up.machine.name, 'peer');
  const kappa = await until('kappa listed', async () => (await hub.ok('GET', '/sessions')).sessions.find((s) => s.id === up.id));
  assert.deepEqual([kappa.tmux, kappa.machine.name], ['kappa-remote', 'peer']);
  await hub.ok('POST', `/sessions/${up.id}/stop`);
  await until('kappa ended', async () => (await hub.api('GET', `/sessions/${up.id}`)).status === 404);

  // "No, exit": it ends before it starts, and its tmux session goes, on its own machine.
  const no = await hub.ok('POST', '/sessions', { machine: 'PEER', cwd: folder('lambda'), name: 'lambda-remote' });
  assert.ok(no.asks, JSON.stringify(no));
  const ended = await hub.ok('POST', `/launches/${encodeURIComponent(no.pane)}/keys`, { choice: 2 });
  assert.equal(ended.state, 'ended', JSON.stringify(ended));
  assert.match(ended.why, /isn't trusted/);
  await until('its tmux session closed', () => tmux('has-session', '-t', '=lambda-remote').status !== 0);

  const unknown = await hub.api('POST', '/sessions', { machine: 'nowhere', cwd: '~' });
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error, /none is called nowhere - there is hub, peer/);
  assert.equal((await hub.api('POST', '/sessions', { machine: 'peer', cwd: '~' }, 'director')).status, 403);
  for (const n of ['gamma-remote', 'kappa-remote']) tmux('kill-session', '-t', `=${n}`);
});

test('with no Slack here, what the owner does reaches the synced machine\'s director straight, and nothing is posted', { skip: !hasTmux, timeout: 90_000 }, async () => {
  assert.equal(hub.cli('slack', 'off').status, 0);
  await until('Slack off on the hub', async () => (await (await fetch(`http://127.0.0.1:${hub.port}/api/slack`)).json()).state === 'off');
  const posts = slack.posts().length;
  await until('idle', async () => (await hub.ok('GET', `/sessions/${BETA}`)).state === 'idle');
  assert.deepEqual(await hub.ok('POST', `/sessions/${BETA}/type`, { text: 'no slack between us' }), { sent: true });
  await until('it typed, on the peer', () => prompts(t.beta.transcript).includes('no slack between us'));
  await until('idle', async () => (await hub.ok('GET', `/sessions/${BETA}`)).state === 'idle');
  await hub.ok('POST', `/sessions/${BETA}/type`, { text: 'ASK once more' });
  await until('it asks', async () => (await hub.ok('GET', `/sessions/${BETA}`)).state === 'waiting');
  const held = await hub.api('POST', `/sessions/${BETA}/type`, { text: 'while it asks' });
  assert.equal(held.status, 409, 'a prompt is answered on purpose, as here');
  assert.match(held.body.error, /it is asking something/);
  const k = await hub.ok('POST', `/sessions/${BETA}/keys`, { choice: 2 });
  assert.equal(typeof k.screen, 'string');
  await until('denied, on the peer', () => replies(t.beta.transcript).at(-1) === 'denied');
  await until('idle', async () => (await hub.ok('GET', `/sessions/${BETA}`)).state === 'idle');
  await hub.ok('POST', `/sessions/${BETA}/command`, { name: 'model', arg: 'opus' });
  await until('/model run, on the peer', () => prompts(t.beta.transcript).some((p) => p.includes('<command-args>opus')));
  // One started there, stopped from here.
  fs.mkdirSync(path.join(peer.home, 'work', 'delta'), { recursive: true });
  const lacks = await hub.api('POST', '/sessions', { machine: 'peer', cwd: '~/work/delta', name: 'delta-remote', effort: 'max' });
  assert.deepEqual([lacks.status, lacks.body.error], [400, 'effort: Claude has no max - one of low, high'], 'its own to say');
  const d = await hub.ok('POST', '/sessions', { machine: 'peer', cwd: '~/work/delta', name: 'delta-remote', provider: 'claude-code', effort: 'high' });
  assert.match(spawnSync('ps', ['-ax', '-o', 'args='], { encoding: 'utf8' }).stdout, new RegExp(`${root}/peer/work/delta --effort high`));
  assert.equal((await hub.ok('GET', `/sessions/${d.id}`)).provider, 'claude-code');
  assert.ok(d.id, JSON.stringify(d));
  await until('delta idle', async () => (await hub.ok('GET', `/sessions/${d.id}`)).state === 'idle');
  await hub.ok('POST', `/sessions/${d.id}/stop`);
  await until('delta ended', async () => (await hub.api('GET', `/sessions/${d.id}`)).status === 404);
  tmux('kill-session', '-t', '=delta-remote');
  await sleep(1000);
  assert.ok(!slack.posts().slice(posts).some((p) => /you, in Overlook/.test(blocksText(p))), 'nothing posted while Slack is off');
});

test('a machine whose tracker is too old, or that can\'t be reached, is named in a 409, and its sessions aren\'t listed', { skip: !hasTmux, timeout: 120_000 }, async () => {
  // A tracker from before the console: it says hello, without saying it answers one, and keeps the link alive.
  const old = path.join(root, 'old-tracker.mjs');
  fs.writeFileSync(old, `const say = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
say({ t: 'hello', v: 1, id: 'abcdef012345', name: 'old', epoch: 'e1', ends: {} });
setInterval(() => say({ t: 'ping' }), 3000);
process.stdin.on('data', () => {}).on('end', () => process.exit(0));
`);
  const add = hub.cli('sync', 'add', 'old.example', '--command', `'${process.execPath}' '${old}'`, '--port', String(hub.port));
  assert.equal(add.status, 0, add.stdout + add.stderr);
  const withOld = await until('the old tracker connected', async () => { const x = await hub.ok('GET', '/sessions'); return x.machines.find((m) => m.name === 'old' && m.online) && x; });
  const oldOne = (await hub.ok('GET', '/machines')).machines.find((m) => m.name === 'old');
  assert.deepEqual(oldOne, { id: 'abcdef012345', name: 'old', here: false, online: true, sessions: null, shares: false }, 'too old to share: how many it runs is unknown');
  assert.deepEqual(withOld.machines.find((m) => m.name === 'old'), oldOne);
  assert.ok(withOld.sessions.some((s) => s.id === BETA), 'the peer\'s sessions still listed beside it');
  const tooOld = await hub.api('POST', '/sessions', { machine: 'old', cwd: '~' });
  assert.equal(tooOld.status, 409);
  assert.match(tooOld.body.error, /^old's tracker is too old to answer this: update it there/);

  // The peer goes away: its sessions go from the list, and what is asked of them says it can't be reached.
  await peer.stop();
  const without = await until('the peer gone', async () => { const x = await hub.ok('GET', '/sessions'); return !x.machines.find((m) => m.name === 'peer').online && x; });
  assert.ok(!without.sessions.some((s) => s.id === BETA));
  const gone = (await hub.ok('GET', '/machines')).machines.find((m) => m.name === 'peer');
  assert.deepEqual([gone.online, gone.sessions, gone.shares], [false, null, true], 'offline: how many it runs is unknown, and it isn\'t known to be too old');
  for (const [method, p, body] of [['GET', `/sessions/${BETA}/screen`], ['POST', `/sessions/${BETA}/input`, { seq: [{ text: 'x' }] }], ['POST', '/sessions', { machine: 'peer', cwd: '~' }]]) {
    const r = await hub.api(method, p, body);
    assert.equal(r.status, 409, `${method} ${p}: ${JSON.stringify(r.body)}`);
    assert.match(r.body.error, /^peer is not connected$/);
  }
  assert.ok(!/director|console/i.test(hub.log.replace(/director\.key/g, '')), `nothing went wrong on the hub: ${hub.log}`);
});
