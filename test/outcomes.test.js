import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ct-outcomes-')));
const home = path.join(root, 'home'), data = path.join(root, 'data'), prof = path.join(home, '.claude');
process.env.CLAUDE_TRACKER_DIR = data;
process.env.HOME = home;
for (const d of [data, path.join(prof, 'projects', 'p')]) fs.mkdirSync(d, { recursive: true });
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const { db, closeDb } = await import('../src/db.js');
const { readOutcomes, outcomesSince, STORE } = await import('../src/outcomes.js');
const { checksIn, commitsIn, dirsIn, madeBy, resultOf, titleOf, ALONE, SHOWN, TOLD } = await import('../src/outcomes-read.js');

const MIN = 60e3, T0 = Math.floor(Date.now() / 1000) * 1000 - 5 * 3600e3;
const at = (m) => T0 + m * MIN;
const git = (dir, m, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8',
  env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_DATE: `${at(m) / 1000} +0000`, GIT_COMMITTER_DATE: `${at(m) / 1000} +0000` } }).trim();
function repo(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  git(dir, 0, 'init', '-q', '-b', 'main');
  git(dir, 0, 'remote', 'add', 'origin', `git@example.com:me/${name}.git`);
  git(dir, -90, 'commit', '-q', '--allow-empty', '-m', 'the first of it');
  git(dir, -89, 'update-ref', '--create-reflog', '-m', 'clone', 'refs/remotes/origin/main', 'HEAD');
  return { dir, commit: (m, msg, ...a) => { git(dir, m, 'commit', '-q', '--allow-empty', '-m', msg, ...a); return git(dir, m, 'rev-parse', 'HEAD'); },
    land: (m, sha = 'HEAD') => git(dir, m, 'update-ref', '-m', 'update by push', 'refs/remotes/origin/main', sha) };
}

const fileOf = (sid, sub) => path.join(prof, 'projects', 'p', sub ? `${sid}/subagents/${sub}.jsonl` : `${sid}.jsonl`);
const put = (file, ...lines) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join('')); };
const stamp = (m) => new Date(at(m)).toISOString();
const ask = (m, id, text, cwd, origin = 'human') => ({ type: 'user', uuid: id, promptId: `p-${id}`, timestamp: stamp(m), cwd, origin: { kind: origin }, message: { role: 'user', content: text } });
let n = 0, last = 0;
const uses = (m, name, input, cwd) => ({ type: 'assistant', timestamp: stamp(m), cwd, effort: 'high', message: { model: 'm-one', content: [{ type: 'tool_use', id: `t${last = ++n}`, name, input }] } });
const result = (m, content = '', is_error = false) => ({ type: 'user', timestamp: stamp(m), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${last}`, content, is_error }] } });
const call = (m, sid, model = 'm-one', sub = 0) => db().prepare('INSERT INTO events (call_id, ts, session_id, model, is_sidechain, cost_usd, account_uuid) VALUES (?, ?, ?, ?, ?, 1, ?)').run(`e${++n}`, at(m), sid, model, sub, 'acct');
const read = (dirs, more = {}) => readOutcomes({ dirs, id: 'box', profiles: [prof], ...more });
const byRef = () => Object.fromEntries(outcomesSince('', 500).outcomes.map((o) => [o.askRef ?? o.id, o]));

test('a command is read for the commits it makes, the folders it works in and the checks it runs', () => {
  assert.equal(commitsIn('git -c user.name=x -C ../a commit -qm "git commit twice" && git log'), 1);
  assert.equal(commitsIn("cat > f <<'EOF'\ngit commit\nEOF\ngit status"), 0);
  assert.equal(commitsIn('git commit-graph write; git log --grep commit'), 0);
  assert.deepEqual(dirsIn('W=/w; cd "$W/a" && git -C ../b commit', '/start'), ['/start', '/w/a', '/w/b']);
  assert.deepEqual(checksIn('cd x && pnpm test --run a.test.ts && git push').map((c) => [c.cmd, c.told]), [['pnpm test', 'pass']]);
  assert.deepEqual(checksIn('echo "pnpm test"; node --test 2>&1 | tail -3').map((c) => [c.cmd, c.told]), [['node --test', null]]);
  assert.deepEqual(checksIn('heavy npx tsc --noEmit').map((c) => [c.cmd, c.told]), [['tsc', 'both']]);
});

test('a check passed or failed only where something says so', () => {
  assert.equal(resultOf({ told: 'both' }, true, true, ''), 0);
  assert.equal(resultOf({ told: 'pass' }, false, false, ''), 1);
  assert.equal(resultOf({ told: 'pass' }, false, true, ''), null, 'the step after it may be what failed');
  assert.equal(resultOf({ told: null }, true, false, 'ℹ pass 9\nℹ fail 0'), 1);
  assert.equal(resultOf({ told: null }, true, false, ' Tests  2 failed | 9 passed (11)'), 0);
  assert.equal(resultOf({ told: null }, false, false, '9 passed'), null, 'whose count it is, of two');
  assert.equal(resultOf({ told: null }, true, false, 'done'), null);
});

test('a title is short, and holds no key', () => {
  assert.equal(titleOf('fix the login\nand here is a lot more'), 'fix the login');
  assert.equal(titleOf('use token: hunter2 for it'), 'use token: … for it');
  assert.equal(titleOf(`deploy with ${'aB3'.repeat(12)} now`), 'deploy with … now');
  assert.ok(titleOf('word '.repeat(50)).length <= 80);
});

test('a commit is taken only on evidence that this command made it', () => {
  const c = (sha, t, subject, repo = '/r') => ({ sha: sha.repeat(40), at: t, authored: t, subject, repo });
  const cmd = (more) => ({ start: 1000, end: 9000, n: 1, cmd: 'git commit -q -F f', repos: ['/r'], ids: [], own: [], ...more });
  const a = c('a', 5000, 'the login works again'), b = c('b', 6000, 'something of another session');
  const made = (x, all, alone = true) => { const r = madeBy(cmd(x), all, () => alone); return [r.sure, r.made.map((m) => m.sha[0]).join('')]; };
  assert.deepEqual(made({ cmd: 'git commit -m "the login works again"' }, [a, b]), [TOLD, 'a']);
  assert.deepEqual(made({ own: ['aaaaaaa'], ids: ['aaaaaaa', 'bbbbbbb'] }, [a, b]), [TOLD, 'a']);
  assert.deepEqual(made({ ids: ['aaaaaaa'] }, [a, b], false), [SHOWN, 'a']);
  assert.deepEqual(made({ ids: ['aaaaaaa', 'bbbbbbb'] }, [a, b], false), [ALONE, ''], 'a log that shows two, with another session at it, tells nothing');
  assert.deepEqual(made({}, [a]), [ALONE, 'a']);
  assert.deepEqual(made({}, [a], false), [ALONE, '']);
  assert.deepEqual(made({}, [a, b]), [ALONE, ''], 'which of the two is not known');
  assert.deepEqual(made({}, [c('a', 5000, 'x', '/other')]), [ALONE, '']);
  assert.deepEqual(made({ ids: ['aaaaaaa'] }, [c('a', 20_000, 'x')]), [TOLD, ''], 'made after it ended');
  assert.deepEqual(made({ ids: ['aaaaaaa'] }, [{ ...a, authored: -60_000 }]), [TOLD, ''], 'a rebase\'s copy of an older one');
});

const app = repo('my-app');
const NOTHING = path.join(root, 'nowhere');

test('an ask becomes an outcome with its models, commits, checks and landing, and is sent again when it changes', async () => {
  const f = fileOf('s1');
  db().prepare('INSERT INTO accounts (account_uuid, email) VALUES (?, ?)').run('acct', 'me@example.com');
  put(f, ask(0, 'a1', 'fix the login\nsecret detail', app.dir), uses(2, 'Bash', { command: 'node --test' }, app.dir), result(3, 'boom', true));
  put(f, uses(4, 'Bash', { command: 'node --test' }, app.dir), result(5, 'fine'));
  put(f, ask(6, 'n1', 'keep going', app.dir), ask(7, 'x1', 'a note from another session', app.dir, 'peer'));
  const sha = app.commit(8, 'The login works again');
  put(f, uses(8, 'Bash', { command: 'git commit -qm "The login works again"' }, app.dir), result(8));
  put(f, ask(20, 'q1', 'why was that?', app.dir));
  call(1, 's1'); call(5, 's1'); call(6, 's1', 'm-two', 1);

  const r = await read([app.dir]);
  assert.equal(r.behind, 0);
  const first = outcomesSince('', 500);
  assert.equal(first.outcomes.length, 1, 'neither the nudge, the other session\'s message nor the question is an outcome');
  const [o] = first.outcomes;
  assert.deepEqual([o.id, o.machine, o.title, o.repo, o.folder, o.askedAt, o.askedBy, o.state], ['box:a1', 'box', 'fix the login', 'me/my-app', 'my-app', at(0), 'owner', 'committed']);
  assert.deepEqual(o.commits, [{ sha, at: at(8), session: 's1' }]);
  assert.deepEqual(o.checks, [{ cmd: 'node --test', ok: false, at: at(3) }, { cmd: 'node --test', ok: true, at: at(5) }]);
  assert.deepEqual(o.roles.map((x) => [x.role, x.provider, x.model, x.effort, x.account, x.startedAt, x.endedAt, x.cost]),
    [['lead', 'claude-code', 'm-one', 'high', 'me@example.com', at(1), at(5), 2], ['subagent', 'claude-code', 'm-two', null, 'me@example.com', at(6), at(6), 1]]);
  assert.deepEqual([o.tries, o.review, o.landedAt, o.landedSha], [null, null, null, null]);
  assert.ok(!JSON.stringify(first).includes('secret detail') && !JSON.stringify(first).includes(root));

  await read([app.dir]);
  assert.deepEqual(outcomesSince(first.next, 500), { outcomes: [], next: first.next }, 'nothing changed, nothing sent');

  app.land(30);
  await read([app.dir]);
  const again = outcomesSince(first.next, 500);
  assert.deepEqual([again.outcomes.length, again.outcomes[0].id, again.outcomes[0].state, again.outcomes[0].landedAt, again.outcomes[0].landedSha], [1, 'box:a1', 'landed', at(30), sha]);
  assert.ok(again.outcomes[0].rev > o.rev);
  assert.equal(typeof again.next, 'string');
  assert.equal(outcomesSince('gone.99', 500).outcomes.length, 1, 'a cursor of another log starts over');
});

test('a subagent\'s commit counts to the ask it worked for, and a rebase\'s copy is where it landed', async () => {
  put(fileOf('s2'), ask(40, 'a2', 'split the page', app.dir), ask(50, 'a3', 'and now the colours', app.dir));
  git(app.dir, 41, 'checkout', '-q', '-b', 'side');
  const sha = app.commit(42, 'The page is in two parts');
  put(fileOf('s2', 'agent-1'), { type: 'user', promptId: 'p-a2', timestamp: stamp(41), message: { role: 'user', content: 'do it' } },
    uses(42, 'Bash', { command: 'git commit -q -F msg && git log -1 --format=%h' }, app.dir), result(42, sha.slice(0, 7)));
  git(app.dir, 43, 'checkout', '-q', 'main'); app.commit(43, 'someone else');
  git(app.dir, 44, 'cherry-pick', '--allow-empty', 'side');
  const copy = git(app.dir, 44, 'rev-parse', 'HEAD');
  app.land(45);
  await read([app.dir]);
  const o = byRef().a2;
  assert.notEqual(copy, sha);
  assert.deepEqual([o.commits.map((c) => [c.sha, c.session]), o.state, o.landedSha, o.landedAt], [[[sha, 's2']], 'landed', copy, at(45)]);
  assert.equal(byRef().a3, undefined);
});

test('a commit in a transcript that git does not have is not in the outcome, and a revert says what it fixes', async () => {
  const bad = byRef().a1.commits[0].sha;
  const sha = app.commit(61, 'Undo it', '-m', `This reverts commit ${bad}.`);
  put(fileOf('s3'), ask(60, 'a4', 'undo the login', app.dir), uses(61, 'Bash', { command: 'git commit -m "Undo it"' }, app.dir), result(61, `[main ${sha.slice(0, 7)}] Undo it`));
  put(fileOf('s3'), uses(62, 'Bash', { command: 'git commit -m "Never made it"' }, app.dir), result(62, '[main abcdef1] Never made it'));
  await read([app.dir]);
  const o = byRef().a4;
  assert.deepEqual(o.commits.map((c) => c.sha), [sha]);
  assert.deepEqual(o.fixes, ['box:a1']);
});

test('work in several repositories is named for the one with most of it, and landed when that did', async () => {
  const main = repo('most-of-it'), side = repo('a-little');
  main.commit(60, 'The larger part begins');
  const sha = main.commit(61, 'The larger part ends');
  side.commit(62, 'The smaller part, made last');
  put(fileOf('s-two'), ask(59, 'two', 'change both', main.dir), uses(60, 'Bash', { command: 'git commit -m "The larger part begins"' }, main.dir), result(60),
    uses(61, 'Bash', { command: 'git commit -m "The larger part ends"' }, main.dir), result(61), uses(62, 'Bash', { command: 'git commit -m "The smaller part, made last"' }, side.dir), result(62));
  const seen = async () => { await read([main.dir, side.dir]); const o = byRef().two; return [o.repo, o.commits.length, o.state, o.landedAt, o.landedSha]; };
  side.land(63);
  assert.deepEqual(await seen(), ['me/most-of-it', 3, 'partly-landed', null, null], 'the other\'s landing is not this one\'s');
  main.land(64);
  assert.deepEqual(await seen(), ['me/most-of-it', 3, 'landed', at(64), sha]);
});

test('a new repository\'s first push is a landing', async () => {
  const dir = path.join(root, 'fresh');
  fs.mkdirSync(dir);
  git(dir, 70, 'init', '-q', '-b', 'main');
  git(dir, 71, 'commit', '-q', '--allow-empty', '-m', 'It begins here');
  git(dir, 72, 'update-ref', '--create-reflog', '-m', 'update by push', 'refs/remotes/origin/main', 'HEAD');
  put(fileOf('s4'), ask(70, 'a5', 'start it', dir), uses(71, 'Bash', { command: 'git commit --allow-empty -m "It begins here"' }, dir), result(71));
  await read([dir]);
  const o = byRef().a5;
  assert.deepEqual([o.repo, o.state, o.landedAt], [null, 'landed', at(72)]);
});

test('read in small pieces, it says the same as read at once', async () => {
  const [small, whole] = ['small', 'whole'].map((x) => path.join(root, `${x}.db`));
  const dirs = [app.dir, path.join(root, 'fresh')];
  let r, passes = 0;
  do { r = await read(dirs, { store: small, budget: 700 }); passes++; } while (r.behind && passes < 60);
  assert.ok(passes > 3 && r.behind === 0, `${passes} passes, ${r.behind} behind`);
  await read(dirs, { store: whole });
  const docs = (s) => outcomesSince('', 500, s).outcomes.map(({ rev, ...o }) => o).sort((a, b) => (a.id < b.id ? -1 : 1));
  assert.deepEqual(docs(small), docs(whole));
});

test('a long outcome keeps its newest commits, and one made anew never has a lower rev', async () => {
  const dir = path.join(root, 'fresh'), was = byRef().a5;
  const shas = [];
  put(fileOf('s8'), ask(100, 'b1', 'many of them', dir));
  for (let i = 0; i < 103; i++) {
    shas.push(git(dir, 101 + i, 'commit', '-q', '--allow-empty', '-m', `Number ${i} of the many`) + git(dir, 0, 'rev-parse', 'HEAD'));
    put(fileOf('s8'), uses(101 + i, 'Bash', { command: `git commit -m "Number ${i} of the many"` }, dir), result(101 + i));
  }
  await read([dir]);
  assert.deepEqual(byRef().b1.commits.map((c) => c.sha), shas.slice(-100));
  for (const x of ['', '-wal', '-shm']) fs.rmSync(STORE + x, { force: true });
  await read([app.dir, dir]);
  assert.ok(byRef().a5.rev > was.rev);
});

test('who asked: the director in what it started, no one\'s guess in what it was handed', async () => {
  const own = db().prepare('INSERT INTO director_sessions VALUES (?, ?, ?)');
  own.run('s5', at(79), 'started'); own.run('s6', at(85), 'handed');
  for (const [s, m, id] of [['s5', 80, 'a6'], ['s6', 80, 'a7'], ['s6', 90, 'a8']]) {
    put(fileOf(s), ask(m, id, `task ${id}`, NOTHING), uses(m + 1, 'Write', { file_path: '/srv/x' }, NOTHING), result(m + 1));
  }
  put(fileOf('s7'), ask(80, 'a9', 'look into it', NOTHING), uses(81, 'Write', { file_path: path.join(os.tmpdir(), 'notes') }, NOTHING), result(81));
  await read([]);
  const o = byRef();
  assert.deepEqual([o.a6.askedBy, o.a7.askedBy, o.a8.askedBy], ['director', 'owner', null]);
  assert.deepEqual([o.a6.repo, o.a6.commits, o.a6.state], [null, [], 'ended']);
  assert.equal(o.a9, undefined, 'a scratch file is no work');
});

test('another agent\'s session is an outcome of what its records hold, and null for the rest', async () => {
  db().prepare('INSERT INTO agent_sessions (session_id, provider, first_ts, last_ts, cwd, title) VALUES (?, ?, ?, ?, ?, ?)').run('cx1', 'codex', at(1), at(9), app.dir, 'tidy up');
  db().prepare('INSERT INTO agent_calls (call_id, provider, ts, session_id, model, cost_usd) VALUES (?, ?, ?, ?, ?, ?)').run('c1', 'codex', at(2), 'cx1', 'gpt-x', 0.5);
  await read([app.dir]);
  const o = byRef()['box:codex:cx1'];
  assert.deepEqual([o.repo, o.title, o.askedAt, o.commits, o.landedAt, o.state], ['me/my-app', 'tidy up', null, null, null, 'ended']);
  assert.deepEqual(o.roles.map((x) => [x.provider, x.model, x.startedAt, x.cost]), [['codex', 'gpt-x', at(2), 0.5]]);
});

test('the API gives it to the owner\'s key alone, a page at a time', async () => {
  const total = outcomesSince('', 500).outcomes.length;
  closeDb();
  const PORT = 47957;
  const proc = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'bin', 'cli.js'), 'serve', '--no-tui', '--port', String(PORT)],
    { env: { ...process.env, CLAUDE_TRACKER_NOTIFY: '0' }, stdio: 'ignore' });
  try {
    const get = async (q, name) => {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/director/outcomes${q}`, { headers: { authorization: `Bearer ${fs.readFileSync(path.join(data, name), 'utf8').trim()}` } });
      return { status: res.status, body: await res.json() };
    };
    let r;
    for (let i = 0; i < 300 && r?.status !== 200; i++) {
      r = await get('?limit=2', 'owner.key').catch(() => null);
      if (r?.status !== 200) await new Promise((ok) => setTimeout(ok, 100));
    }
    assert.equal(r?.status, 200);
    assert.match(r.body.machine, /^[0-9a-f]{12}$/);
    r = await get('?after=nonsense.5&limit=500', 'owner.key');
    assert.equal(r.body.outcomes.length, total);
    const seen = [];
    let next = '';
    for (let i = 0; i < 20; i++) {
      r = await get(`?limit=2&after=${encodeURIComponent(next)}`, 'owner.key');
      assert.equal(typeof r.body.next, 'string');
      if (!r.body.outcomes.length) break;
      assert.ok(r.body.outcomes.length <= 2);
      seen.push(...r.body.outcomes.map((o) => o.id));
      next = r.body.next;
    }
    assert.equal(r.body.next, next);
    assert.deepEqual([seen.length, new Set(seen).size], [total, total]);
    assert.equal((await get('', 'director.key')).status, 403);
  } finally { const gone = new Promise((ok) => proc.once('exit', ok)); proc.kill(); await gone; }
  assert.ok(fs.existsSync(STORE));
});
