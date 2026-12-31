import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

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
const { accepted, placeOf, publicHalf, sign } = await import('../src/release.js');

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

/* --- signed releases: the keys are made here, and are no one's --- */

const pair = () => { const { privateKey } = crypto.generateKeyPairSync('ed25519'); return { privateKey, half: publicHalf(privateKey) }; };
const tagged = (p, name, text, commit) => { git(p.dev, 'tag', '-f', '-a', '--cleanup=verbatim', '-m', text, name, commit); git(p.dev, 'push', '-qf', 'origin', `refs/tags/${name}`); };

test('with a key, only what the owner signed is taken, and never backwards', async () => {
  const [a, b, stranger] = [pair(), pair(), pair()];
  const p = project('claude-tracker', () => {});
  const look = (more = {}) => lookAt(p.dir, ['claude-tracker'], { release: { ...accepted(JSON.stringify({ origins: [p.origin], keys: [a.half] })), ...more } });
  const two = p.push({ 'note.txt': 'two' });
  let r = await look();
  assert.deepEqual([r.to, r.behind, r.unsigned, r.stuck], [undefined, 1, true, false]);
  assert.match(r.why, /not in a signed release/);
  tagged(p, 'release/1', sign(1, two, stranger.privateKey), two);
  r = await look();
  assert.deepEqual([r.to, r.unsigned, r.stuck], [undefined, true, true]);
  assert.match(r.why, /release 1 is not signed by a key this version takes/);
  // A right signature, of another commit or another number, says nothing of this one.
  tagged(p, 'release/1', sign(1, p.first, a.privateKey), two);
  assert.equal((await look()).to, undefined);
  tagged(p, 'release/1', sign(2, two, a.privateKey).replace('release 2', 'release 1'), two);
  assert.equal((await look()).to, undefined);

  tagged(p, 'release/1', sign(1, two, a.privateKey), two);
  const three = p.push({ 'note.txt': 'three' });
  assert.deepEqual(await look(), { behind: 2, from: p.first, to: two, release: 1 }, 'what is signed, not what is newest');
  assert.match((await look({ last: 1 })).why, /release 1 is not newer than/, 'a number already had');
  assert.match((await look({ origins: ['github.com/someone/claude-tracker'] })).why, /another repository/);
  assert.match((await look({ broken: true, keys: [] })).why, /release-keys\.json cannot be read/);
  git(p.dir, 'merge', '-q', '--ff-only', two);

  // The next key is brought in by a release signed with the one it follows; those yet to take that one go through it.
  tagged(p, 'release/2', sign(2, three, a.privateKey), three);
  const four = p.push({ 'note.txt': 'four' });
  tagged(p, 'release/3', sign(3, four, b.privateKey), four);
  assert.equal((await look()).to, three);
  git(p.dir, 'merge', '-q', '--ff-only', three);
  assert.equal((await look()).to, undefined);
  assert.equal((await look({ keys: accepted(JSON.stringify({ origins: [], keys: [a.half, b.half] })).keys })).to, four);
  // Main put back to an older commit: nothing to go to.
  git(p.dev, 'push', '-qf', 'origin', `${two}:main`);
  assert.equal((await look()).to, undefined);
  assert.throws(() => accepted(JSON.stringify({ origins: [], keys: [a.half, b.half, stranger.half] })), /at most 2/);
  assert.throws(() => accepted(JSON.stringify({ origins: [], keys: ['bm90IGEga2V5'] })));
});

test('an origin is compared whole, however it is written', () => {
  for (const u of ['git@github.com:Xaxis/claude-tracker.git', 'https://github.com/xaxis/claude-tracker', 'https://t@github.com/Xaxis/claude-tracker.git/', 'ssh://git@github.com/Xaxis/claude-tracker.git', 'ssh://git@github.com:22/Xaxis/claude-tracker']) assert.equal(placeOf(u), 'github.com/xaxis/claude-tracker', u);
  for (const u of ['git@github.com:other/claude-tracker.git', 'https://github.com.evil.example/Xaxis/claude-tracker', 'https://evil.example/github.com/Xaxis/claude-tracker', 'http://github.com/Xaxis/claude-tracker', 'git://github.com/Xaxis/claude-tracker']) assert.notEqual(placeOf(u), 'github.com/xaxis/claude-tracker', u);
  const here = JSON.parse(fs.readFileSync(path.join(REPO, 'release-keys.json'), 'utf8'));
  assert.ok(here.origins.map(placeOf).includes('github.com/xaxis/claude-tracker'));
});

test('scripts/release signs what is on main, with a key kept elsewhere that machines take', () => {
  const p = project('claude-tracker', (d) => { for (const f of ['scripts/release', 'src/release.js', 'package.json']) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.copyFileSync(path.join(REPO, f), path.join(d, f)); } });
  const keys = path.join(root, 'keys'); fs.mkdirSync(keys);
  const key = path.join(keys, 'k.pem'), next = path.join(keys, 'next.pem');
  const run = (...a) => { const r = spawnSync(process.execPath, [path.join(p.dev, 'scripts', 'release'), ...a], { env: { ...env, RELEASE_PASSPHRASE: 'not a real one', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' }, encoding: 'utf8' }); return { ok: r.status === 0, said: r.stdout + r.stderr }; };
  const no = (why, ...a) => { const r = run(...a); assert.equal(r.ok, false, r.said); assert.match(r.said, why); };
  no(/outside this repository/, 'keygen', path.join(p.dev, 'k.pem'));
  assert.ok(run('keygen', key).ok);
  const half = run('keygen', next).said.trim().split('\n').at(-1);
  assert.equal(fs.statSync(key).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(key, 'utf8'), /ENCRYPTED/);
  no(/EEXIST/, 'keygen', key);
  const first = publicHalf(crypto.createPrivateKey({ key: fs.readFileSync(key), passphrase: 'not a real one' }));
  const list = (...k) => ({ 'release-keys.json': JSON.stringify({ origins: [p.origin], keys: k }) });
  p.push(list());
  no(/do not take this key/, '--key', key);
  const one = p.push(list(first));
  fs.chmodSync(key, 0o644); no(/others can read/, '--key', key); fs.chmodSync(key, 0o600);
  fs.writeFileSync(path.join(p.dev, 'x'), ''); no(/not committed/, '--key', key); fs.rmSync(path.join(p.dev, 'x'));
  assert.match(run('--key', key).said, new RegExp(`release 1: ${one.slice(0, 7)}`));
  no(/is release 1 already/, '--key', key);
  git(p.dev, 'commit', '-q', '--allow-empty', '-m', 'not pushed'); no(/not on the origin's main/, '--key', key);
  p.push(list(first, half));
  no(/machines on release 1 do not take this key/, '--key', next);
  assert.ok(run('--key', key).ok);
  p.push(list(half));
  assert.match(run('--key', next).said, /release 3/);
  assert.equal(git(p.origin, 'tag', '-l'), 'release/1\nrelease/2\nrelease/3');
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
  const files = execFileSync('git', ['-C', REPO, 'ls-files', '-co', '--exclude-standard', 'bin', 'src', 'web', 'scripts', 'package.json', 'release-keys.json'], { encoding: 'utf8' }).trim().split('\n').filter((f) => fs.existsSync(path.join(REPO, f)));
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

  // The crossing: a version with a key is reached as any was, unsigned. From there only a signed one is.
  const { privateKey, half } = pair();
  const keyed = p.push({ 'release-keys.json': JSON.stringify({ origins: [p.origin], keys: [half] }) });
  assert.equal((await ended(keyed)).last.ok, true);
  const five = p.push({ 'note.txt': 'five' });
  await until('it to say the next is not signed', () => updateState().tracker?.unsigned && updateState().tracker.behind === 1);
  assert.equal(p.head(), keyed);
  tagged(p, 'release/1', sign(1, five, pair().privateKey), five);
  await until('it to say who signed that is not known', () => updateState().tracker?.stuck);
  assert.equal(p.head(), keyed);
  assert.match(execFileSync(process.execPath, [path.join(p.dir, 'bin', 'cli.js'), 'update'], { env, encoding: 'utf8' }), /not updated: release 1 is not signed by a key this version takes/);
  assert.ok((await (await fetch(`http://127.0.0.1:${port}/api/overview`)).json()).sync.notes.some((x) => /release 1 is not signed/.test(x)), 'the dashboard says so');
  tagged(p, 'release/1', sign(1, five, privateKey), five);
  p.push({ 'note.txt': 'six' });
  assert.equal((await ended(five)).last.ok, true);
  assert.equal(p.head(), five);
  assert.equal(updateState().tracker.release, 1);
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
