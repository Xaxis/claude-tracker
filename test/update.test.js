import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

/*
 * The tracker updating itself, for real: a checkout cloned from an origin of
 * our own, its service kept running by a stand-in for systemd and launchd that
 * starts it again whenever it ends, as both are told to.
 */

const REPO = path.join(import.meta.dirname, '..');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ct-update-')));
const home = path.join(root, 'home'), bin = path.join(root, 'bin'), data = path.join(root, 'data'), pidFile = path.join(root, 'pid');
for (const d of [path.join(home, '.claude', 'projects'), bin]) fs.mkdirSync(d, { recursive: true });
// All the tracker asks of either: the pid of what it runs.
fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/sh\necho LoadState=loaded; echo SubState=running; echo MainPID=$(cat ${pidFile})\n`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'launchctl'), `#!/bin/sh\necho "state = running"; echo "pid = $(cat ${pidFile})"\n`, { mode: 0o755 });
const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, CLAUDE_TRACKER_DIR: data, CLAUDE_TRACKER_NOTIFY: '0', GIT_CONFIG_GLOBAL: '/dev/null',
  CLAUDE_TRACKER_UPDATE_TICK: '400', CLAUDE_TRACKER_UPDATE_PROOF: '3', CLAUDE_TRACKER_UPDATE_TRIES: '15',
  BOX_HEAVY_DIR: path.join(root, 'heavy'), BOX_PRIORITY_FILE: path.join(root, 'priority.json') };
delete env.CLAUDE_CONFIG_DIR;
Object.assign(process.env, { HOME: home, CLAUDE_TRACKER_DIR: data, GIT_CONFIG_GLOBAL: '/dev/null' });
const { lookAt, updateCore, updateState, updateNote, updatesOn, setUpdates } = await import('../src/update.js');

const git = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
/** An origin, the clone changes are pushed to it from, and a machine's own clone of it. */
function project(name, fill) {
  const at = path.join(root, `${name}-of-${fs.readdirSync(root).length}`);
  const origin = path.join(at, `${name}.git`), dev = path.join(at, 'dev'), dir = path.join(at, name);
  fs.mkdirSync(dev, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  git(dev, 'init', '-q', '-b', 'main');
  git(dev, 'remote', 'add', 'origin', origin);
  const push = (files, msg = 'more') => {
    for (const [f, s] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dev, f)), { recursive: true }); fs.writeFileSync(path.join(dev, f), s, { mode: /\.sh$|^bin\/|\.py$/.test(f) ? 0o755 : 0o644 }); }
    git(dev, 'add', '-A'); git(dev, 'commit', '-qm', msg); git(dev, 'push', '-q', 'origin', 'main');
    return git(dev, 'rev-parse', 'HEAD');
  };
  fill(dev);
  const first = push({ 'note.txt': 'one' }, 'first');
  execFileSync('git', ['clone', '-q', origin, dir]);
  return { origin, dev, dir, push, first, head: () => git(dir, 'rev-parse', 'HEAD') };
}

test('a checkout moves only when it is behind, clean, on main, and nobody works in it', async () => {
  const names = ['claude-tracker'];
  const fresh = () => project('claude-tracker', () => {});
  const p = fresh(), look = (q, more) => lookAt(q.dir, names, more);
  assert.deepEqual(await look(p), { behind: 0 });
  const to = p.push({ 'note.txt': 'two' });
  assert.deepEqual(await look(p), { behind: 1, from: p.first, to });
  assert.match((await look(p, { cwds: [path.join(p.dir, 'src')] })).why, /a session is working in it/);
  assert.equal((await look(p, { cwds: [`${p.dir}-other`] })).to, to, 'a folder beside it is not in it');
  assert.match((await look(p, { bad: [to] })).why, /did not work there/);
  assert.match((await lookAt(p.dir, ['other'])).why, /another repository/);
  assert.match((await lookAt(path.join(p.dir, '.git'), names)).why, /not a git checkout/);

  const refused = async (change, why) => { const q = fresh(); q.push({ 'note.txt': 'two' }); change(q); const r = await look(q); assert.match(r.why, why); assert.equal(r.to, undefined); return q; };
  await refused((q) => fs.writeFileSync(path.join(q.dir, 'note.txt'), 'mine'), /changes of its own/);
  await refused((q) => fs.writeFileSync(path.join(q.dir, 'new.txt'), 'mine'), /changes of its own/);
  await refused((q) => git(q.dir, 'commit', '-q', '--allow-empty', '-m', 'mine'), /commits of its own/);
  await refused((q) => git(q.dir, 'checkout', '-qb', 'mine'), /not on main/);
  const q = await refused((x) => git(x.dir, 'worktree', 'add', '-q', '-b', 'side', `${x.dir}-side`), /worked on in worktrees/);
  assert.match((await lookAt(`${q.dir}-side`, names)).why, /is a worktree/);

  // The development checkout: behind and clean, but pushed from. After two quiet weeks it is a machine like any other.
  const d = await refused((x) => { git(x.dir, 'push', '-q', 'origin', 'HEAD:refs/heads/topic'); }, /worked on in it/);
  assert.ok((await look(d, { now: Date.now() + 15 * 86400e3 })).to);

  fs.renameSync(p.origin, `${p.origin}.away`);
  assert.deepEqual(await look(p), { unreachable: true });
});

test('claude-core is installed again when it moves, and goes back when its guard is broken', async () => {
  const guard = (body) => `import json,sys\nc=json.load(sys.stdin)["tool_input"]["command"]\n${body}\n`;
  const good = guard('sys.exit(2 if c == "git stash" else 0)');
  const p = project('claude-core', (d) => {
    fs.mkdirSync(path.join(d, 'hooks'));
    fs.writeFileSync(path.join(d, 'hooks', 'guard-bash.py'), good);
    fs.writeFileSync(path.join(d, 'install.sh'), `#!/bin/sh\ncat "$(dirname "$0")/note.txt" >> ${root}/installed\n`, { mode: 0o755 });
  });
  const step = async (files) => { const from = p.head(), to = p.push(files); await updateCore(p.dir, await lookAt(p.dir, ['claude-core'])); return [from, to]; };
  let [, to] = await step({ 'note.txt': 'two ' });
  assert.equal(p.head(), to);
  assert.equal(updateState().core.last.ok, true);
  for (const [why, body] of [[/`git stash` with 1/, 'nonsense('], [/`git stash` with 0/, 'pass'], [/`true` with 2/, 'sys.exit(2)']]) {
    const [from, bad] = await step({ 'note.txt': 'bad ', 'hooks/guard-bash.py': guard(body) });
    assert.equal(p.head(), from, 'back where it was');
    const s = updateState().core;
    assert.deepEqual([s.last.ok, s.last.to, s.bad.at(-1)], [false, bad, bad]);
    assert.match(s.last.error, why);
  }
  [, to] = await step({ 'note.txt': 'good ', 'hooks/guard-bash.py': good });
  assert.equal(p.head(), to, 'the version after a bad one is taken');
  assert.equal(fs.readFileSync(path.join(root, 'installed'), 'utf8'), 'two bad two bad two bad two good ', 'going back installs what it went back to');
});

test('a machine that is behind is told of with what will happen, and only what the owner has to do is said unasked', () => {
  const up = (tracker, core = null, on = true) => ({ on, tracker, core });
  assert.match(updateNote('Mac', 'older', undefined), /On Mac, once: git pull/);
  assert.match(updateNote('Mac', 'older', up({ why: null })), /updates itself within minutes/);
  assert.match(updateNote('Mac', 'older', up({ why: 'it has changes of its own' })), /does not update: it has changes of its own\.$/);
  assert.match(updateNote('Mac', 'older', up(null, null, false)), /claude-tracker update on/);
  assert.equal(updateNote('Mac', null, up({ why: 'x', stuck: true })), null);
  assert.equal(updateNote('Mac', null, up(null, { why: 'worked on', stuck: false })), null);
  assert.match(updateNote(null, null, up(null, { why: 'it has changes of its own', stuck: true })), /^claude-core on this machine does not update/);
});

const port = 27963;
let stopped = false, child = null, starts = 0;
test.after(async () => {
  stopped = true;
  child?.kill('SIGKILL');
  try { process.kill(updateState().tracker?.proving, 'SIGKILL'); } catch { /* none left */ }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('the running tracker takes a new version, goes back from one that does not work, and takes the next', { timeout: 240_000 }, async () => {
  const files = execFileSync('git', ['-C', REPO, 'ls-files', '-co', '--exclude-standard', 'bin', 'src', 'web', 'package.json'], { encoding: 'utf8' }).trim().split('\n').filter((f) => fs.existsSync(path.join(REPO, f)));
  const p = project('claude-tracker', (d) => { for (const f of files) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.copyFileSync(path.join(REPO, f), path.join(d, f)); } });
  const service = () => {
    if (stopped) return;
    starts++;
    child = spawn(process.execPath, [path.join(p.dir, 'bin', 'cli.js'), 'serve', '--no-tui', '--port', String(port)], { env, stdio: ['ignore', 'ignore', fs.openSync(path.join(root, 'err'), 'a')] });
    fs.writeFileSync(pidFile, String(child.pid));
    child.on('exit', () => setTimeout(service, 500));
  };
  const health = () => fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) }).then((r) => r.json(), () => null);
  const until = async (what, fn, ms = 60_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 150))) { const v = await fn(); if (v) return v; }
    throw new Error(`timed out waiting for ${what}: ${JSON.stringify(updateState())} ${fs.readFileSync(path.join(root, 'err'), 'utf8').slice(-800)}`);
  };
  const ended = (to) => until(`the update to ${to.slice(0, 7)}`, () => { const t = updateState().tracker; return t?.last?.to === to && !t.proving && t; });

  assert.equal(updatesOn(), false, 'off where claude-core is not installed');
  service();
  const one = await until('the tracker', health);
  const two = p.push({ 'note.txt': 'two' });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(p.head(), p.first, 'off, it stays where it is');

  setUpdates(true);
  assert.equal((await ended(two)).last.ok, true);
  assert.equal(p.head(), two);
  const after = await health();
  assert.notEqual(after.pid, one.pid, 'a new process runs it');

  // One that cannot even start, then one that starts and never answers.
  const server = fs.readFileSync(path.join(p.dev, 'src', 'server.js'), 'utf8');
  for (const broken of ['this is not code', server.replace('export async function serve(', 'export async function serve() { await new Promise((r) => setTimeout(r, 1e8)); }\nasync function before(')]) {
    const bad = p.push({ 'src/server.js': broken });
    const t = await ended(bad);
    assert.equal(t.last.ok, false);
    assert.equal(p.head(), two, 'back where it was');
    const h = await until('the old version', health);
    assert.equal(git(p.dir, 'status', '--porcelain'), '');
    const n = starts;
    await new Promise((r) => setTimeout(r, 2500));
    assert.deepEqual([starts, p.head(), (await health()).pid], [n, two, h.pid], 'and it is not tried again');
    assert.match(updateState().tracker.why, new RegExp(`${bad.slice(0, 7)} did not work`));
  }

  const good = p.push({ 'src/server.js': server, 'note.txt': 'three' });
  assert.equal((await ended(good)).last.ok, true);
  assert.equal(p.head(), good);
  assert.equal(updateState().tracker.why, null);
});

test('whether another machine updates itself is kept with what it reports, or the owner would be told to do it by hand', async () => {
  const { db } = await import('../src/db.js');
  const { remoteMachines, saveState } = await import('../src/replica.js');
  db().prepare('INSERT INTO sync_machines (machine_id, name, epoch, last_seen) VALUES (?,?,?,?)').run('m1', 'Mac', 'e', Date.now());
  const up = { on: true, tracker: { behind: 1, why: null, stuck: false, last: { from: 'a1', to: 'b2', at: 5, ok: false, error: 'it did not answer' } }, core: null };
  const theirs = (update) => { saveState('m1', { build: { id: 'abc1234', at: 1 }, ...(update ? { update } : {}) }); return remoteMachines()[0].update; };
  assert.deepEqual(theirs(up), up);
  assert.match(updateNote('Mac', 'older', theirs(up)), /updates itself within minutes/);
  assert.match(updateNote('Mac', 'older', theirs(null)), /once: git pull/);
});
