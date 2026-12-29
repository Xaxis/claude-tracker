import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fakeSlack } from '../fakes/slack.js';

/*
 * What a planner's service asks of the board and of a start by name, against a
 * real tracker with the fake Claude in real tmux panes. Every exchange it
 * names is kept in fixtures/board-api.json, which other programs build
 * against: this fails when an answer's shape is no longer the one there.
 * UPDATE_FIXTURES=1 records it again.
 */
const REPO = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const CLI = path.join(REPO, 'bin', 'cli.js'), FAKE = path.join(REPO, 'fakes', 'claude.js');
const FIXTURE = path.join(REPO, 'test', 'fixtures', 'board-api.json');
const skip = spawnSync('tmux', ['-V']).status !== 0 && 'needs tmux';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-boardapi-'));
const sock = path.join(root, 'tmux.sock');
const PORT = 27971;
const home = path.join(root, 'home'), data = path.join(home, 'data'), prof = path.join(home, '.claude');
for (const x of ['projects', 'sessions']) fs.mkdirSync(path.join(prof, x), { recursive: true });
fs.mkdirSync(data);
fs.writeFileSync(path.join(prof, 'settings.json'), '{}');
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'box-acct', emailAddress: 'you@example.com' } }));
fs.mkdirSync(path.join(root, 'bin'));
fs.symlinkSync(process.execPath, path.join(root, 'bin', 'claude'));
const env0 = { ...process.env, NO_COLOR: '1' };
for (const k of Object.keys(env0)) if (/^(CLAUDE|TMUX|OVERLOOK|BOARD)/.test(k)) delete env0[k];
env0.TMUX_TMPDIR = path.join(root, 'tmux-tmp');
fs.mkdirSync(env0.TMUX_TMPDIR);
const tmux = (...a) => spawnSync('tmux', ['-S', sock, ...a], { encoding: 'utf8', env: env0 });
process.on('exit', () => { proc?.kill('SIGKILL'); tmux('kill-server'); fs.rmSync(root, { recursive: true, force: true }); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 30_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err; }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}
let slack, proc, log = '';
const env = () => ({ ...env0, HOME: home, CLAUDE_TRACKER_DIR: data, CLAUDE_TRACKER_NOTIFY: '0', CLAUDE_TRACKER_SLACK_API: slack.api, CLAUDE_TRACKER_PANES_MS: '250',
  CLAUDE_TRACKER_LAUNCH: `'${path.join(root, 'bin', 'claude')}' '${FAKE}' '${prof}' "$('${process.execPath}' -p 'crypto.randomUUID()')" "$PWD"`, CLAUDE_TRACKER_DIRECTOR_LAUNCH_S: '8,60',
  BOX_GPU_DIR: path.join(home, 'gpu'), BOX_HEAVY_DIR: path.join(home, 'heavy'), BOX_GPU_STATE: path.join(home, 'gs'), BOX_PRIORITY_FILE: path.join(home, 'p.json') });
async function serve() {
  proc = spawn(process.execPath, [CLI, 'serve', '--no-tui', '--port', String(PORT)], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [proc.stdout, proc.stderr]) s.on('data', (b) => { log += b; });
  await until('the tracker', async () => (await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok);
  await until('Slack', async () => (await (await fetch(`http://127.0.0.1:${PORT}/api/slack`)).json()).state === 'connected');
}
/** Stopped with no warning, as a crash or a power cut stops it. */
const crash = () => new Promise((r) => { proc.once('exit', r); proc.kill('SIGKILL'); });

/** One request with the owner's, the director's or a session's key. */
async function api(as, method, p, body) {
  const session = as.id ? { 'x-session': as.id } : {};
  const key = fs.readFileSync(path.join(data, `${as.id ? 'board' : as}.key`), 'utf8').trim();
  const r = await fetch(`http://127.0.0.1:${PORT}/api/director${p}`, { method, headers: { authorization: `Bearer ${key}`, ...session }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
const kept = {};
/** One worth keeping: asked, checked, and recorded under a name. */
async function rec(name, as, method, p, body, status = 200) {
  const r = await api(as, method, p, body);
  assert.equal(r.status, status, `${name}: ${JSON.stringify(r.body)}`);
  kept[name] = { key: as.id ? 'session' : as, method, path: `/api/director${p}`, ...(body ? { body } : {}), status: r.status, response: r.body };
  return r.body;
}
const ok = async (...a) => { const r = await api(...a); assert.equal(r.status, 200, JSON.stringify([a.slice(1), r.body])); return r.body; };
const board = (as, tool, body = {}) => ok(as, 'POST', `/board/${tool}`, body);

const folder = (name, start) => {
  const x = path.join(home, 'work', name);
  fs.mkdirSync(x, { recursive: true });
  if (start) fs.writeFileSync(path.join(x, '.fake-start'), JSON.stringify(start));
  return x;
};
const prompts = (cwd, id) => { try { return fs.readFileSync(path.join(prof, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.type === 'user' && e.origin?.kind === 'human').map((e) => e.message.content); } catch { return []; } };
const panesIn = (dir) => tmux('list-panes', '-a', '-F', '#{pane_id} #{pane_current_path}').stdout.split('\n').filter((l) => l.endsWith(` ${dir}`));
const app = folder('my-app');

test.before(async () => {
  if (skip) return;
  slack = await fakeSlack();
  fs.writeFileSync(path.join(data, 'slack.json'), JSON.stringify({ botToken: 'xoxb-test', appToken: 'xapp-test', team: 'T1', url: 'https://test.slack.com/', owner: 'U1', channel: 'C1' }), { mode: 0o600 });
  spawnSync(process.execPath, [CLI, 'sync', 'name', 'box'], { env: env() });
  // The owner's own, by hand: it also puts every start on this test's tmux server.
  tmux('new-session', '-d', '-s', 'ann', '-c', app, 'sh');
  tmux('send-keys', '-t', 'ann', `'${path.join(root, 'bin', 'claude')}' '${FAKE}' '${prof}' ${ann.id} '${app}'`, 'Enter');
  await serve();
  await until('ann', async () => (await ok('owner', 'GET', '/sessions')).sessions.some((s) => s.id === ann.id));
});
test.after(() => { proc?.kill(); slack?.close(); });

const ann = { id: 'aaaaaaaa-1111-2222-3333-444444444444' };
let bea, cal;

test('a start by name starts one session, asked twice at once, again, or once it has ended', { skip, timeout: 90_000 }, async () => {
  const start = { cwd: app, name: 'bea', prompt: 'hello', ref: 'task-7' };
  const [x, y] = await Promise.all([rec('start with a ref', 'director', 'POST', '/sessions', start), api('director', 'POST', '/sessions', start)]);
  bea = { id: x.id };
  assert.match(x.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual([y.status, y.body.id], [200, x.id]);
  const again = await rec('start with the same ref, still running', 'director', 'POST', '/sessions', start);
  assert.deepEqual([again.id, again.again, again.ref], [x.id, true, 'task-7']);
  assert.ok(['idle', 'working'].includes(again.state));
  const other = await ok('director', 'POST', '/sessions', { cwd: app, name: 'cal', ref: 'task-8' });
  cal = { id: other.id };
  assert.notEqual(other.id, x.id);
  await until('its first message', () => prompts(app, x.id).includes('hello'));
  const gone = await ok('director', 'POST', '/sessions', { cwd: app, name: 'dot', ref: 'task-9' });
  await ok('director', 'POST', `/sessions/${gone.id}/stop`);
  await until('it to end', async () => !(await ok('owner', 'GET', '/sessions')).sessions.some((s) => s.id === gone.id));
  const ended = await rec('start with the same ref, once it has ended', 'director', 'POST', '/sessions', { cwd: app, name: 'dot', ref: 'task-9' });
  assert.deepEqual([ended.id, ended.state], [gone.id, 'ended']);
  assert.equal(tmux('list-sessions').stdout.split('\n').filter((l) => /^(bea|cal|dot)/.test(l)).length, 2);
  // The owner's own refs are apart from the director's.
  const own = await ok('owner', 'POST', '/sessions', { cwd: folder('own'), name: 'own', ref: 'task-7' });
  assert.notEqual(own.id, x.id);
  assert.equal((await ok('owner', 'POST', '/sessions', { cwd: folder('own'), name: 'own', ref: 'task-7' })).id, own.id);
});

test('a start under way when the tracker is killed is the one given back after it, its first message typed once', { skip, timeout: 120_000 }, async () => {
  for (const as of ['director', 'owner']) {
    const cwd = folder(`slow-${as}`, { after: 6000 });
    const start = { cwd, name: `slow-${as}`, prompt: `once, ${as}`, ref: 'slow' };
    const lost = api(as, 'POST', '/sessions', start).catch(() => null);
    await until('its pane', () => panesIn(cwd).length === 1);
    await crash();
    assert.equal(await lost, null, 'its answer never came');
    await serve();
    const [x, y] = await Promise.all([ok(as, 'POST', '/sessions', start), ok(as, 'POST', '/sessions', start)]);
    assert.equal(x.id, y.id);
    const up = await until(`${as}'s to be up`, async () => { const r = await ok(as, 'POST', '/sessions', start); return r.id && r; });
    await until('its first message', () => prompts(cwd, up.id).length);
    // Up, and killed again: the same one, and nothing typed twice.
    await crash();
    await serve();
    assert.equal((await ok(as, 'POST', '/sessions', start)).id, up.id);
    await sleep(1500);
    assert.deepEqual(prompts(cwd, up.id), [`once, ${as}`]);
    assert.equal(panesIn(cwd).length, 1);
    assert.equal((await ok('owner', 'GET', `/sessions/${up.id}`)).owner, as);
  }
});

test('a start that failed before there was a session may be asked for again by the same name', { skip, timeout: 90_000 }, async () => {
  const cwd = folder('dies', { then: 'die' });
  const bad = await api('director', 'POST', '/sessions', { cwd, name: 'dies', ref: 'retry' });
  assert.equal(bad.status, 409, JSON.stringify(bad.body));
  fs.rmSync(path.join(cwd, '.fake-start'));
  const good = await ok('director', 'POST', '/sessions', { cwd, name: 'dies', ref: 'retry' });
  assert.match(good.id, /^[0-9a-f-]{36}$/);
  assert.equal(good.again, undefined);
  assert.equal((await api('director', 'POST', '/sessions', { cwd: path.join(home, 'nowhere'), ref: 'r2' })).status, 400);
  assert.match((await ok('director', 'POST', '/sessions', { cwd: folder('somewhere'), ref: 'r2' })).id, /^[0-9a-f-]{36}$/);
});

test('settings are read and set with a planner\'s key, set with the owner\'s alone', { skip }, async () => {
  assert.deepEqual((await ok('director', 'GET', '/board/settings')).projects, {});
  await rec('settings: turn a project on', 'owner', 'POST', '/board/settings', { project: 'my-app', on: true, mayMessage: [['my-app/*', '*'], ['my-lib/lead', '*']] });
  const now = await rec('settings: as they are', 'director', 'GET', '/board/settings');
  assert.deepEqual(now.projects['my-app'], { on: true, mayMessage: [['my-app/*', '*'], ['my-lib/lead', '*']] });
  assert.equal((await api('director', 'POST', '/board/settings', { project: 'my-app', on: false })).status, 403);
  assert.equal((await api(ann, 'GET', '/board/settings')).status, 404);
});

test('a planner\'s task goes to whom it says: no session claims it, and naming another replaces one still running', { skip, timeout: 60_000 }, async () => {
  const want = { project: 'my-app', title: 'Fix the sign-in page', detail: 'The button does nothing on a phone.', commit: 'a1b2c3d4e5f60718293a4b5c6d7e8f9001122334', ref: 'task-7' };
  const task = await rec('add', 'director', 'POST', '/board/add', want);
  assert.equal((await rec('add again with the same ref', 'director', 'POST', '/board/add', want)).id, task.id);
  const no = await rec('claim refused: a session asking for a planner\'s task', ann, 'POST', '/board/claim', { task: task.id }, 403);
  assert.match(no.error, /the director's or the owner's to give out/);
  await rec('claim', 'director', 'POST', '/board/claim', { task: task.id, session: bea.id });
  const swapped = await rec('claim for another while the first still runs', 'director', 'POST', '/board/claim', { task: task.id, session: cal.id });
  assert.equal(swapped.task.holder.session, cal.id);
  assert.equal(swapped.entries.at(-1).replaced.session, bea.id);
  for (const [tool, body] of [['finish', { outcome: 'done' }], ['handoff', { commands: [], commit: want.commit }]]) {
    const r = await api(bea, 'POST', `/board/${tool}`, { task: task.id, ...body });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /has it, not you/);
  }
  await board(cal, 'result', { task: task.id, cmd: 'npm test', output: '1 failed', ok: false, commit: want.commit });
  await board(cal, 'decide', { task: task.id, text: 'Keep the old button', why: 'the new one is not ready' });
  await board(cal, 'handoff', { task: task.id, commit: want.commit, commands: [{ cmd: 'npm test', output: '1 failed', ok: false }], ruledOut: ['the network: it answers'], open: ['is Safari 15 meant to work?'], failed: true, diagnosis: 'the click never arrives' });
  assert.equal((await api(cal, 'POST', '/board/claim', { task: task.id })).status, 403, 'given back, it is still the planner\'s to give');
  await board('director', 'claim', { task: task.id, session: bea.id });
  await board(bea, 'finish', { task: task.id, outcome: 'released', note: 'out of time' });
  await board('owner', 'claim', { task: task.id, session: bea.id });
  await board(bea, 'finish', { task: task.id, outcome: 'done', note: 'it works on a phone', commit: want.commit });
  await rec('claim refused: a task that has ended', 'director', 'POST', '/board/claim', { task: task.id, session: cal.id }, 409);
  // A session's own keeps the rules between sessions.
  const own = await board(ann, 'add', { title: 'Tidy the tests' });
  await board(bea, 'claim', { task: own.id });
  assert.equal((await api('director', 'POST', '/board/claim', { task: own.id, session: cal.id })).status, 409);
  await board(bea, 'finish', { task: own.id, outcome: 'dropped', note: 'not worth it' });
});

test('what is unread is by session, whose it is, and what no one has; showing it is an event', { skip, timeout: 60_000 }, async () => {
  const say = { to: bea.id, text: 'Start with the phone layout', ref: 'message-1' };
  const m = await rec('say', 'director', 'POST', '/board/say', say);
  assert.deepEqual([m.sent, m.queued, m.held], [false, true, null]);
  const held = await board('director', 'add', { project: 'my-app', title: 'Update the docs', ref: 'task-20' });
  const free = await board('director', 'add', { project: 'my-app', title: 'Add a sitemap', ref: 'task-21' });
  await board('director', 'claim', { task: held.id, session: ann.id });
  await board('director', 'say', { task: held.id, text: 'The headings changed' });
  await board('director', 'say', { task: free.id, text: 'Only public pages' });
  const { unread } = await rec('inbox: what is unread', 'director', 'POST', '/board/inbox', { project: 'my-app' });
  assert.deepEqual(unread.sessions.map((s) => [s.session, s.owner, s.entries.length]).sort(), [[ann.id, 'owner', 1], [bea.id, 'director', 1]].sort());
  assert.deepEqual(unread.tasks.map((t) => [t.task, t.entries.length]), [[free.id, 1]]);
  assert.equal((await board(bea, 'tasks')).unreadCount, 1);
  const before = (await ok('director', 'GET', '/events?after=0')).next;
  // As the hook does it: shown, then said to be.
  const hook = spawn(process.execPath, [CLI, 'board', 'hook'], { env: env(), stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  hook.stdout.on('data', (b) => { out += b; });
  hook.stdin.end(JSON.stringify({ session_id: bea.id, hook_event_name: 'UserPromptSubmit' }));
  await new Promise((r) => hook.on('close', r));
  assert.match(out, /Start with the phone layout/);
  const { events } = await ok('director', 'GET', `/events?after=${before}`);
  const e = events.find((x) => x.kind === 'board_read');
  assert.deepEqual([e.session, e.detail], [bea.id, { entries: [{ id: m.id, ref: 'message-1', task: null }] }]);
  kept['event: board_read'] = { key: 'director', method: 'GET', path: '/api/director/events?after=<seq>', status: 200, response: { events: [e], next: e.seq } };
  await api(bea, 'POST', '/board/read', { ids: [m.id] });
  assert.equal((await ok('director', 'GET', `/events?after=${before}`)).events.filter((x) => x.kind === 'board_read').length, 1, 'once');
  assert.deepEqual([(await board('director', 'say', say)).id, (await board('director', 'say', say)).sent], [m.id, true]);
});

test('the board\'s entries, every kind, as a planner reads them - and the fixture says so', { skip, timeout: 60_000 }, async () => {
  const page = await rec('entries: a page', 'owner', 'GET', '/board?limit=100');
  const kinds = page.entries.map((e) => (e.replaced ? 'claim, replacing' : e.kind));
  for (const k of ['task', 'claim', 'claim, replacing', 'result', 'decision', 'handoff', 'message', 'release', 'done', 'dropped']) assert.ok(kinds.includes(k), k);
  const empty = await rec('entries: none since', 'owner', 'GET', `/board?after=${page.next}`);
  assert.deepEqual([empty.entries, empty.next], [[], page.next]);
  await ok('owner', 'POST', '/board/settings', { project: 'my-app', on: false });
  await rec('refused: the project is off', 'director', 'POST', '/board/add', { project: 'my-app', title: 'x' }, 409);

  const now = JSON.parse(JSON.stringify(kept).replaceAll(root + '/home', '/home/you').replaceAll(root, '/tmp/tmux'));
  if (process.env.UPDATE_FIXTURES) fs.writeFileSync(FIXTURE, `${JSON.stringify(now, null, 2)}\n`);
  /** Keys and types; a list is what its members are, whichever and however many. */
  const shape = (v) => (Array.isArray(v) ? [...new Set(v.map((x) => JSON.stringify(shape(x))))].sort()
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape(v[k])])) : v === null ? 'null' : typeof v);
  const there = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  assert.deepEqual(Object.keys(now).sort(), Object.keys(there).sort());
  for (const k of Object.keys(now)) assert.deepEqual(shape({ ...now[k], path: '' }), shape({ ...there[k], path: '' }), `${k}: not the shape in the fixture. If that is meant, UPDATE_FIXTURES=1, and tell whoever reads it`);
});
