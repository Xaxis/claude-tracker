import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fakeSlack } from '../fakes/slack.js';
import { holds } from '../fakes/fixture.js';

/*
 * Going on with another provider: a real tracker, the fake Claude Code and Pal,
 * a made-up agent known to it only by its `session` (fakes/pal-provider.js), in
 * tmux panes on a server of their own. What Overlook reads and answers is kept
 * in fixtures/fallback-api.json.
 */
const REPO = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const FAKES = path.join(REPO, 'fakes'), CLI = path.join(REPO, 'bin', 'cli.js'), SRC = new URL('../src/', import.meta.url).href;
const skip = spawnSync('tmux', ['-V']).status !== 0 && 'needs tmux';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-fallback-'));
const sock = path.join(root, 'tmux.sock');
const env0 = { ...process.env };
for (const k of ['TMUX', 'TMUX_PANE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_TRACKER_EXTRA_DIRS', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'FALLBACK_OWNER_ASKED']) delete env0[k];
env0.TMUX_TMPDIR = path.join(root, 'tmux-tmp');
fs.mkdirSync(env0.TMUX_TMPDIR);
const tmux = (...args) => spawnSync('tmux', ['-S', sock, ...args], { encoding: 'utf8', env: env0 });
const PORT = 27983;
const home = path.join(root, 'box'), data = path.join(home, 'data'), prof = path.join(home, '.claude'), pal = path.join(home, 'pal');
let proc, slack, env, log = '';
process.on('exit', () => { proc?.kill(); tmux('kill-server'); fs.rmSync(root, { recursive: true, force: true }); });
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => process.exit(1));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 60_000) {   // a move stops one session and gives the next 20 s: longer on a busy machine
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err; }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}\n${JSON.stringify(await moves().catch(() => null), null, 1)}\n${log}\n${tmux('list-panes', '-a', '-F', '#{session_name}').stdout.trim().split('\n').map((n) => `--- ${n}\n${tmux('capture-pane', '-p', '-t', `=${n}:`).stdout.trim()}`).join('\n')}`);
}
const work = (name) => { const d = path.join(home, 'work', name); fs.mkdirSync(d, { recursive: true }); return d; };
const bin = (name) => path.join(root, 'bin', name);
const CLAUDE = `'${bin('claude')}' '${path.join(FAKES, 'claude.js')}' '${prof}' "$('${process.execPath}' -p 'crypto.randomUUID()')" "$PWD"`;

async function call(who, method, p, body) {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/director${p}`, {
    // Not kept open: a `cli` run holds this process up past the server's 5 s, and the next call would go into a closed one.
    method, headers: { authorization: `Bearer ${fs.readFileSync(path.join(data, `${who}.key`), 'utf8').trim()}`, connection: 'close', 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
async function ok(...args) {
  const r = await call(...args);
  assert.equal(r.status, 200, `${args.slice(0, 3).join(' ')}: ${JSON.stringify(r.body)}`);
  return r.body;
}
const kept = {};
async function rec(name, who, method, p, body, status = 200) {
  const r = await call(who, method, p, body);
  assert.equal(r.status, status, `${name}: ${JSON.stringify(r.body)}`);
  kept[name] = { key: who, method, path: `/api/director${p}`, ...(body ? { body } : {}), status, response: r.body };
  return r.body;
}
const cli = (args, more = {}) => spawnSync(process.execPath, [CLI, 'fallback', ...args], { encoding: 'utf8', env: { ...env, ...more } });
const set = (b) => ok('owner', 'POST', '/fallback', b);
const PAL = { provider: 'pal', model: 'large', effort: 'great' };
const moves = async () => (await ok('director', 'GET', '/fallback')).moves;
const moveOf = async (id) => (await moves()).find((m) => m.from.session === id);
const became = (id, status) => until(`its move ${status}`, async () => { const m = await moveOf(id); return m?.status === status && m; });
const sessions = async () => (await ok('owner', 'GET', '/sessions')).sessions;
const alive = async (id) => (await sessions()).some((s) => s.id === id);
const text = (m) => JSON.stringify(m?.blocks ?? []) + (m?.text ?? '');
const posts = () => [...slack.messages.values()];
const question = (id) => until('the question in Slack', () => posts().find((m) => m.blocks?.some((b) => b.type === 'actions' && b.elements.some((e) => e.action_id.startsWith('ct:move') && e.value.includes(id)))));
const buttons = (m) => m.blocks.filter((b) => b.type === 'actions').flatMap((b) => b.elements);
const tap = (m, i, user = 'U1') => slack.push('interactive', { type: 'block_actions', user: { id: user }, channel: { id: 'C1' }, message: { ts: m.ts }, actions: [{ action_id: buttons(m)[i].action_id, value: buttons(m)[i].value }] });
const palTold = (id) => fs.readFileSync(path.join(pal, 'talks', `${id}.ndjson`), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.who === 'me').map((e) => e.what);
const typeIn = (name, words) => { tmux('send-keys', '-t', `=${name}:`, '-l', words); tmux('send-keys', '-t', `=${name}:`, 'Enter'); };
/** A move's first session is told to have ended once, as part of it, and after the move is told to be stopping it. */
async function left(id, move) {
  const { events } = await ok('director', 'GET', '/events?after=0');
  const its = events.filter((e) => e.session === id), out = its.filter((e) => e.kind === 'exited');
  assert.deepEqual(out.map((e) => e.detail?.moving), [move]);
  assert.ok(its.find((e) => e.kind === 'fallback' && e.detail.status === 'stopping').seq < out[0].seq);
  return out[0];
}
/** A Claude the owner started by hand in a folder of its own. */
async function claude(name) {
  tmux('new-session', '-d', '-s', name, '-x', '120', '-y', '40', '-c', work(name), 'sh');
  typeIn(name, CLAUDE);
  return (await until(`${name} listed`, async () => (await sessions()).find((s) => s.tmux === name))).id;
}
/** Out of usage for `s` seconds, which the tracker has seen. */
async function spend(name, id, s = 7200) {
  typeIn(name, `LIMIT ${s}`);
  await until('it stopped on its limit', async () => (await ok('owner', 'GET', `/sessions/${id}/turns?after=0`)).turns.at(-1)?.error?.kind === 'rate_limit');
}
const settle = () => sleep(4000);   // several looks, and longer than a session must be still
function serve() {
  proc = spawn(process.execPath, ['--import', path.join(FAKES, 'pal-provider.js'), CLI, 'serve', '--no-tui', '--port', String(PORT)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [proc.stdout, proc.stderr]) s.on('data', (b) => { log += b; });
  return until('the tracker', async () => (await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok);
}
const stop = (sig) => new Promise((r) => { if (!proc || proc.exitCode !== null || proc.signalCode) return r(); proc.once('exit', r); proc.kill(sig); });
const child = (body) => { const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', body], { env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
const t = {};

test.before(async () => {
  if (skip) return;
  for (const d of [path.join(prof, 'projects'), path.join(prof, 'sessions'), data, pal, path.join(root, 'bin'), path.join(root, 'path')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(prof, 'settings.json'), '{}');
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'A', emailAddress: 'a@example.com' } }));
  for (const n of ['claude', 'pal']) fs.symlinkSync(process.execPath, bin(n));
  fs.writeFileSync(path.join(root, 'path', 'claude'), '#!/bin/sh\n[ "$*" = --help ] || exit 9\necho "  --effort <level>  Effort (low, high)"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'path', 'codex'), `#!/bin/sh\ncase "$*" in "login status") ;; "debug models") echo '{"models":[{"slug":"gpt-a","visibility":"list","supported_reasoning_levels":[]}]}' ;; *) echo no >&2; exit 1 ;; esac\n`, { mode: 0o755 });
  slack = await fakeSlack();
  fs.writeFileSync(path.join(data, 'slack.json'), JSON.stringify({ botToken: 'xoxb-test', appToken: 'xapp-test', team: 'T1', url: 'https://test.slack.com/', owner: 'U1', channel: 'C1' }), { mode: 0o600 });
  env = {
    ...env0, PATH: `${path.join(root, 'path')}:${env0.PATH}`, HOME: home, CLAUDE_TRACKER_DIR: data, CLAUDE_TRACKER_NOTIFY: '0', NO_COLOR: '1', CLAUDE_TRACKER_SLACK_API: slack.api, CLAUDE_TRACKER_PLATFORM: 'linux',
    CLAUDE_TRACKER_PANES_MS: '250', CLAUDE_TRACKER_LAUNCH: CLAUDE, CLAUDE_TRACKER_DIRECTOR_LAUNCH_S: '8,20', CLAUDE_TRACKER_FALLBACK_S: '0.5,1',
    PAL_HOME: pal, PAL_LAUNCH: `PAL_HOME='${pal}' '${bin('pal')}' '${path.join(FAKES, 'pal.js')}'`,
    BOX_GPU_DIR: path.join(home, 'box-gpu'), BOX_HEAVY_DIR: path.join(home, 'box-heavy'), BOX_GPU_STATE: path.join(home, 'gpu-state'),
  };
  spawnSync(process.execPath, [CLI, 'sync', 'name', 'box'], { env });
  tmux('new-session', '-d', '-s', 'keep', 'sh');
  await serve();
});
test.after(async () => { await stop(); slack?.close(); });

test('off, as it is until set: one out of usage waits, and nothing is asked, typed or written', { skip, timeout: 180_000 }, async () => {
  assert.deepEqual((await rec('never set', 'director', 'GET', '/fallback')), { settings: { overall: { mode: 'off', provider: null, model: null, effort: null, waitMin: 60 }, projects: {} }, moves: [], machine: { id: kept['never set'].response.machine.id, name: 'box', here: true } });
  t.a = await claude('alpha');
  typeIn('alpha', 'build the shed');
  await until('its answer', async () => (await ok('owner', 'GET', `/sessions/${t.a}/turns?after=0`)).turns.some((x) => x.answer === 'echo: build the shed'));
  await spend('alpha', t.a);
  const screen = tmux('capture-pane', '-p', '-t', '=alpha:').stdout, sent = posts().length;
  await settle();
  assert.equal(tmux('capture-pane', '-p', '-t', '=alpha:').stdout, screen);
  assert.ok(await alive(t.a));
  assert.deepEqual(await moves(), []);
  assert.ok(!fs.existsSync(path.join(data, 'fallback.json')));
  assert.ok(!posts().slice(sent).some((m) => /go on with/i.test(text(m))));
});

test('only the owner sets it, and only to one that could take the work', { skip, timeout: 180_000 }, async () => {
  await rec('refused: the director sets it', 'director', 'POST', '/fallback', { mode: 'auto', ...PAL }, 403);
  const no = async (b, status, error) => { const r = await call('owner', 'POST', '/fallback', b); assert.equal(r.status, status, JSON.stringify(r.body)); assert.match(r.body.error, error); };
  await no({ mode: 'auto' }, 400, /^provider: one of claude-code, codex, pal/);
  await no({ mode: 'auto', provider: 'pal' }, 400, /^model: which/);
  await no({ mode: 'auto', provider: 'pal', model: 'opus' }, 400, /Pal has no opus/);
  await no({ mode: 'auto', ...PAL, effort: 'max' }, 400, /Pal has no max/);
  await no({ mode: 'auto', ...PAL, waitMin: -1 }, 400, /^waitMin/);
  await no({ mode: 'sometimes' }, 400, /^mode/);
  await no({ mode: null }, 400, /name the project/);
  assert.match((await rec('refused: one that may only read', 'owner', 'POST', '/fallback', { mode: 'auto', provider: 'codex', model: 'gpt-a' }, 409)).error, /^Codex can't take over work: .*codex-guard is not installed.*its sandbox can run no command here: no/);
  const agent = cli(['auto', '--to', 'pal', '--model', 'large'], { CLAUDECODE: '1' });
  assert.equal(agent.status, 1);
  assert.match(agent.stderr, /only the owner says/);
  assert.ok(!fs.existsSync(path.join(data, 'fallback.json')), 'nothing was set by any of these');
  const own = cli(['auto', 'shed', '--to', 'pal', '--model', 'large', '--effort', 'great', '--wait', '30']);
  assert.equal(own.status, 0, own.stderr);
  assert.match(own.stdout, /shed {2}goes on by itself with pal \(large, great\), if the wait is over 30 minutes/);
  assert.equal(fs.statSync(path.join(data, 'fallback.json')).mode & 0o777, 0o600);
  assert.equal(cli(['unset', 'shed']).status, 0);
  assert.deepEqual((await ok('owner', 'GET', '/fallback')).settings.projects, {});
});

test('ask: one question in Slack, whose no lets it wait, and is not asked again', { skip, timeout: 180_000 }, async () => {
  await rec('set overall', 'owner', 'POST', '/fallback', { mode: 'ask', ...PAL });
  const m = await became(t.a, 'asked');
  const q = await question(m.id);
  assert.match(text(q), /<@U1> .*Claude in alpha is out of usage on every account until .*Should Pal \(large, great\) go on with it\? With no answer, it waits/);
  assert.deepEqual(buttons(q).map((b) => b.text.text), ['Go on with Pal', 'Let it wait']);
  await rec('one asked about', 'director', 'GET', '/fallback');
  await rec('refused: the director answers', 'director', 'POST', `/fallback/${m.id}`, { move: true }, 403);
  tap(q, 0, 'U2');
  await settle();
  assert.equal((await moveOf(t.a)).status, 'asked', 'someone else\'s tap is nobody\'s, and no answer waits');
  tap(q, 1);
  await became(t.a, 'waits');
  await until('its buttons gone', () => !buttons(slack.messages.get(q.ts)).length && /waits for its limit/.test(text(slack.messages.get(q.ts))));
  await settle();
  assert.equal((await moves()).length, 1);
  assert.ok(await alive(t.a));
});

test('yes: the first has ended before the next starts in its folder, told what was asked, done and left', { skip, timeout: 180_000 }, async () => {
  const cwd = work('alpha'), git = (...a) => assert.equal(spawnSync('git', ['-C', cwd, '-c', 'user.name=a', '-c', 'user.email=a@example.com', ...a]).status, 0);
  git('init', '-q', '-b', 'shed');
  fs.writeFileSync(path.join(cwd, 'roof.txt'), 'flat\n');
  git('add', 'roof.txt'); git('commit', '-qm', 'A roof');
  fs.writeFileSync(path.join(cwd, 'roof.txt'), 'pitched\n');
  const pid = fs.readdirSync(path.join(prof, 'sessions')).find((f) => fs.readFileSync(path.join(prof, 'sessions', f), 'utf8').includes(t.a)).replace('.json', '');
  const { id } = await moveOf(t.a);
  await rec('answer: move', 'owner', 'POST', `/fallback/${id}`, { move: true });
  const m = await became(t.a, 'moved');
  assert.throws(() => process.kill(Number(pid), 0), 'the first is gone');
  assert.ok(!await alive(t.a));
  const [told] = await until('it told', () => palTold(m.to.session));
  for (const want of ['build the shed', 'echo: build the shed', 'On shed at', 'A roof', 'M roof.txt', 'Claude was doing it and ran out of usage']) assert.ok(told.includes(want), `${want} in:\n${told}`);
  const s = (await sessions()).find((x) => x.id === m.to.session);
  assert.deepEqual([s.provider, s.cwd, s.owner], ['pal', cwd, 'owner']);
  await rec('one moved', 'owner', 'GET', '/fallback');
  const out = await left(t.a, id);
  await rec('its first session has ended', 'director', 'GET', `/events?after=${out.seq - 1}`);
  await rec('refused: answered already', 'owner', 'POST', `/fallback/${id}`, { move: true }, 409);
  assert.ok(tmux('has-session', '-t', `=${m.to.tmux}`).status === 0, 'on the tmux server the first was on');
  t.pal = m.to.session; t.palTmux = m.to.tmux;
});

test('work moves once; and it goes from any provider to any', { skip, timeout: 180_000 }, async () => {
  await set({ mode: 'auto', provider: 'claude-code', model: 'opus', waitMin: 0 });
  await until('it idle', async () => (await sessions()).find((s) => s.id === t.pal)?.state === 'idle');
  typeIn(t.palTmux, 'limit reached');
  await until('it stopped', () => palTold(t.pal).at(-1) === 'limit reached');
  await settle();
  assert.ok(await alive(t.pal), 'it waits, as it was moved here already');
  assert.equal(await moveOf(t.pal), undefined);
  const { id } = await ok('owner', 'POST', '/sessions', { cwd: work('bravo'), provider: 'pal', prompt: 'limit now', name: 'bravo' });
  const m = await became(id, 'moved');
  assert.equal(m.until, null, 'Pal does not say until when');
  assert.equal((await sessions()).find((s) => s.id === m.to.session).provider, 'claude-code');
  await until('the owner told', () => posts().some((x) => /Pal in bravo.* ran out of usage, so Claude \(opus\) went on with it/.test(text(x))));
});

test('by itself: never one the owner is at, never for a short wait, never with an account left', { skip, timeout: 120_000 }, async () => {
  await set({ mode: 'off' });
  t.c = await claude('charlie');
  await spend('charlie', t.c);
  tmux('send-keys', '-t', '=charlie:', '-l', 'half a thought');
  await set({ project: 'charlie', mode: 'auto', ...PAL, waitMin: 60 });
  await settle();
  assert.equal(await moveOf(t.c), undefined, 'with something in its input box');
  assert.match(tmux('capture-pane', '-p', '-t', '=charlie:').stdout, /half a thought/);
  await set({ project: 'charlie', mode: 'auto', ...PAL, waitMin: 600 });
  for (let i = 0; i < 14; i++) tmux('send-keys', '-t', '=charlie:', 'BSpace');
  await settle();
  assert.equal(await moveOf(t.c), undefined, 'back sooner than the owner would wait');
  // A spare account with room: failover's to use, on or off.
  child(`const now = Date.now(); const { db } = await import('${SRC}db.js'); const F = await import('${SRC}failover.js'); const fs = await import('node:fs');
    db().prepare("INSERT INTO accounts (account_uuid, email, last_seen) VALUES ('B', 'b@example.com', ?)").run(now);
    const s = F.makeSpare('b@example.com');
    fs.writeFileSync(s.dir + '/.credentials.json', JSON.stringify({ claudeAiOauth: { accessToken: 'at', refreshToken: 'rt', expiresAt: now + 3600e3, scopes: [] } }));
    fs.writeFileSync(s.dir + '/.claude.json', JSON.stringify({ oauthAccount: { accountUuid: 'B', emailAddress: 'b@example.com' } }));`);
  await set({ project: 'charlie', mode: 'auto', ...PAL, waitMin: 60 });
  await settle();
  assert.equal(await moveOf(t.c), undefined, 'with an account of its own left');
  assert.ok(await alive(t.c));
  fs.rmSync(path.join(home, '.claude-pool-b'), { recursive: true });
  const m = await became(t.c, 'moved');
  assert.equal(m.mode, 'auto');
});

test('one that can\'t start is said to have failed, with how to go on where it was, and can be tried again', { skip, timeout: 180_000 }, async () => {
  const id = await claude('delta');
  fs.writeFileSync(path.join(work('delta'), '.pal-dies'), '');
  await set({ project: 'delta', mode: 'auto', ...PAL });
  await spend('delta', id);
  const m = await became(id, 'failed');
  assert.ok(!await alive(id));
  await until('the owner told how to go on', () => posts().some((x) => text(x).includes(`claude --resume ${id}`)));
  await settle();
  assert.equal((await moveOf(id)).status, 'failed', 'and it is not tried again by itself');
  fs.rmSync(path.join(work('delta'), '.pal-dies'));
  assert.equal(cli(['move', m.id]).status, 0);
  const again = await became(id, 'moved');
  assert.match((await until('it told', () => palTold(again.to.session)))[0], /ran out of usage/);
});

test('a first session that ends while the tracker is down is told to have ended, as part of its move', { skip, timeout: 180_000 }, async () => {
  const id = await claude('golf'), slow = path.join(prof, 'slow-exit');
  const file = fs.readdirSync(path.join(prof, 'sessions')).map((f) => path.join(prof, 'sessions', f)).find((f) => fs.readFileSync(f, 'utf8').includes(id));
  const pid = Number(path.basename(file, '.json'));
  await spend('golf', id);
  fs.writeFileSync(slow, '');
  await set({ project: 'golf', mode: 'auto', ...PAL });
  await until('it told to end', () => /Exiting/.test(tmux('capture-pane', '-p', '-t', '=golf:').stdout));
  await stop('SIGKILL');
  process.kill(pid, 0);   // throws, had it gone while the tracker could see
  fs.rmSync(slow);
  await until('it gone', () => { try { process.kill(pid, 0); return false; } catch { return true; } });
  await serve();
  const m = await became(id, 'moved');
  await left(id, m.id);
});

test('a tracker killed in the middle goes on from there, and starts one, not two', { skip, timeout: 180_000 }, async () => {
  const id = await claude('echo');
  await spend('echo', id);
  await set({ project: 'echo', mode: 'auto', ...PAL });
  await until('the first told to end', async () => ['stopping', 'starting'].includes((await moveOf(id))?.status));
  await stop('SIGKILL');
  await sleep(1000);
  await serve();
  const m = await became(id, 'moved');
  await settle();
  assert.deepEqual((await sessions()).filter((s) => s.cwd === work('echo')).map((s) => s.id), [m.to.session]);
  await left(id, m.id);
});

test('the director\'s goes on as the director\'s', { skip, timeout: 180_000 }, async () => {
  await set({ project: 'foxtrot', mode: 'auto', ...PAL });
  const { id } = await until('one started', async () => { const r = await call('director', 'POST', '/sessions', { cwd: work('foxtrot'), provider: 'claude-code', prompt: 'LIMIT 7200', ref: 'job-1' }); return r.status === 200 && r.body; });
  const m = await became(id, 'moved');
  assert.equal(m.owner, 'director');
  await left(id, m.id);
  assert.equal((await sessions()).find((s) => s.id === m.to.session).owner, 'director');
  const { events } = await ok('director', 'GET', '/events?after=0');
  assert.ok(events.some((e) => e.kind === 'fallback' && e.session === id && e.detail.status === 'moved' && e.detail.to.session === m.to.session));
  assert.ok(!events.some((e) => e.session === id && /crash/.test(e.kind)), 'its going is not a crash');
});

test('what Overlook reads is as the fixture says', { skip }, () => {
  holds(path.join(REPO, 'test', 'fixtures', 'fallback-api.json'), JSON.parse(JSON.stringify(kept).replaceAll(home, '/home/you').replaceAll(root, '/tmp/tmux')));
});
