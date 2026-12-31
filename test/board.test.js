import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

/*
 * The board end to end: two real trackers, synced as `sync add` links them, and
 * sessions that are processes registered as Claude Code registers itself, each
 * with its own copy of the tool server started under it as Claude Code starts one.
 */
const REPO = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const CLI = path.join(REPO, 'bin', 'cli.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-board-'));
const fakeSsh = path.join(root, 'ssh');
fs.writeFileSync(fakeSsh, '#!/bin/sh\nwhile [ $# -gt 1 ]; do shift; done\nexec sh -c "$1"\n', { mode: 0o755 });
// A session: registers itself, then runs what it is given beneath it, sharing its input and output.
const HOST = path.join(root, 'host.mjs');
fs.writeFileSync(HOST, `import fs from 'node:fs'; import { spawn } from 'node:child_process';
const [reg, id, name, ...cmd] = process.argv.slice(2);
const put = (sessionId) => fs.writeFileSync(reg + '/' + process.pid + '.json', JSON.stringify({ pid: process.pid, sessionId, cwd: process.cwd(), kind: 'interactive', name, status: 'idle', startedAt: Date.now(), updatedAt: Date.now(), statusUpdatedAt: Date.now() }));
put(id);
process.on('SIGUSR2', () => put('cleared-' + id));
spawn(cmd[0], cmd.slice(1), { stdio: 'inherit' }).on('close', (c) => { fs.rmSync(reg + '/' + process.pid + '.json', { force: true }); process.exit(c); });`);
const env0 = { ...process.env, NO_COLOR: '1' };
for (const k of Object.keys(env0)) if (/^(CLAUDE|TMUX|OVERLOOK|BOARD)/.test(k)) delete env0[k];

async function until(what, fn, ms = 40_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err; }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

const started = [];
function box(name, port) {
  const home = path.join(root, name), data = path.join(home, 'data'), prof = path.join(home, '.claude');
  for (const d of ['projects', 'sessions']) fs.mkdirSync(path.join(prof, d), { recursive: true });
  const env = { ...env0, HOME: home, CLAUDE_TRACKER_DIR: data, CLAUDE_TRACKER_NOTIFY: '0', SYNC_OWNER_ASKED: '1', CLAUDE_TRACKER_SSH: fakeSsh,
    BOX_GPU_DIR: path.join(home, 'gpu'), BOX_HEAVY_DIR: path.join(home, 'heavy'), BOX_GPU_STATE: path.join(home, 'gs'), BOX_PRIORITY_FILE: path.join(home, 'p.json') };
  const folder = (project) => { const d = path.join(home, 'work', project); if (!fs.existsSync(d)) { fs.mkdirSync(d, { recursive: true }); execFileSync('git', ['init', '-q', d]); execFileSync('git', ['-C', d, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'one']); } return d; };
  const host = (id, who, cmd, project, stdio) => spawn(process.execPath, [HOST, path.join(prof, 'sessions'), id, who, ...cmd], { cwd: folder(project), env, stdio });
  return {
    name, port, home, data, env, folder,
    cli: (...a) => spawnSync(process.execPath, [CLI, ...a], { env, encoding: 'utf8', timeout: 60_000, cwd: home }),
    serve() { this.proc = spawn(process.execPath, [CLI, 'serve', '--no-tui', '--port', String(port)], { env, stdio: 'ignore' }); started.push(this.proc); return until(`${name} to serve`, async () => (await fetch(`http://127.0.0.1:${port}/api/health`)).ok); },
    async api(method, p, body, key = 'owner', headers = {}) {
      const r = await fetch(`http://127.0.0.1:${port}/api/director/board${p}`, { method, headers: { authorization: `Bearer ${fs.readFileSync(path.join(data, `${key}.key`), 'utf8').trim()}`, ...headers }, body: body && JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    },
    /** Run a command beneath a session of that id, as its shell tool does. */
    under: (id, who, project, args, input = '') => new Promise((resolve) => {
      const p = host(id, who, [process.execPath, CLI, ...args], project, ['pipe', 'pipe', 'pipe']);
      let out = '', err = '';
      p.stdout.on('data', (b) => { out += b; }); p.stderr.on('data', (b) => { err += b; });
      p.on('close', (code) => resolve({ code, out, err }));
      p.stdin.end(input);
    }),
    async session(id, who, project) {
      const p = host(id, who, [process.execPath, CLI, 'board', 'mcp'], project, ['pipe', 'pipe', 'inherit']);
      started.push(p);
      const asked = new Map();
      let n = 0;
      readline.createInterface({ input: p.stdout }).on('line', (l) => { const m = JSON.parse(l); asked.get(m.id)?.(m); });
      const rpc = (method, params) => new Promise((r) => { asked.set(++n, r); p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`); });
      const { result } = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
      p.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      const call = async (name, args = {}) => { const r = (await rpc('tools/call', { name, arguments: args })).result; return { bad: !!r.isError, text: r.content[0].text }; };
      return { id, p, rpc, call, about: result.instructions,
        async ok(name, args) { const r = await call(name, args); assert.equal(r.bad, false, `${who} ${name}: ${r.text}`); return JSON.parse(r.text.slice(r.text.indexOf('{'))); },
        async no(name, args, why) { const r = await call(name, args); assert.equal(r.bad, true, `${name} went through: ${r.text}`); assert.match(r.text, why); },
        end: () => new Promise((r) => { p.once('close', r); p.stdin.end(); }) };
    },
  };
}

const a = box('one', 27961), b = box('two', 27962);
let ann, bob, cat, dan;
test.after(() => { for (const p of started) p.kill(); fs.rmSync(root, { recursive: true, force: true }); });

test('it is off until the owner turns it on, and no session can', { timeout: 120_000 }, async () => {
  for (const m of [a, b]) { assert.equal(m.cli('sync', 'name', m.name).status, 0); await m.serve(); }
  const hook = JSON.stringify({ session_id: 'ann-1', hook_event_name: 'PostToolUse' });
  assert.deepEqual(await a.under('ann-1', 'ann', 'app', ['board', 'hook'], hook), { code: 0, out: '', err: '' });
  ann = await a.session('ann-1', 'ann', 'app');
  await ann.no('add', { title: 'x' }, /no board is on/);
  const r = await a.under('ann-1', 'ann', 'app', ['board', 'on', 'app']);
  assert.equal(r.code, 1);
  assert.match(r.err, /only the owner/);
  for (const m of [a, b]) assert.match(m.cli('board', 'on', 'app').stdout, /^on for: app\nOnly sessions started from now on have it/);
  assert.equal((await a.api('POST', '/settings', { project: 'app', on: false }, 'board', { 'x-session': 'ann-1' })).status, 403);
  assert.equal((await a.api('POST', '/settings', { project: 'app', on: false }, 'director')).status, 403);
  assert.equal((await a.api('POST', '/tasks', {}, 'board', { 'x-session': 'nobody' })).status, 403, 'a session that is not running here');
  assert.equal((await a.api('GET', '', null, 'board')).status, 401, 'its key opens only what a session does');
  assert.equal((await a.api('POST', '/tasks', {}, 'owner', { origin: `http://127.0.0.1:${a.port}` })).status, 403, 'never a web page');
  assert.equal(b.cli('sync', 'add', 'one.example', '--command', `CLAUDE_TRACKER_DIR='${a.data}' '${process.execPath}' '${CLI}' sync serve`, '--port', String(b.port)).status, 0);
  // Each may drive the other, as their owner has it.
  for (const [m, o] of [[a, b], [b, a]]) await until(`${m.name} to let ${o.name} drive it`, () => m.cli('sync', 'drive', o.name, 'on').status === 0);
  const other = await a.session('eve-1', 'eve', 'other');
  await other.no('tasks', {}, /the board is off for other/);
  await other.end();
});

test('many sessions claim one task at once and one has it', { timeout: 60_000 }, async () => {
  const rivals = [ann, bob = await a.session('bob-1', 'bob', 'app'), ...await Promise.all([1, 2, 3, 4].map((n) => a.session(`rival-${n}`, `rival${n}`, 'app')))];
  for (let round = 0; round < 5; round++) {
    const task = await ann.ok('add', { title: `round ${round}` });
    assert.match(task.commit, /^[0-9a-f]{40}$/, 'from the commit of the folder it was added in');
    const got = await Promise.all(rivals.map((s) => s.call('claim', { task: task.id })));
    const won = rivals.filter((_, i) => !got[i].bad);
    assert.equal(won.length, 1);
    for (const g of got.filter((x) => x.bad)) assert.match(g.text, /has it, and is still running/);
    const { task: t, entries } = await ann.ok('task', { task: task.id });
    assert.equal(t.holder.session, won[0].id);
    assert.equal(entries.filter((e) => e.kind === 'claim').length, 1);
    const loser = rivals.find((s) => s !== won[0]);
    await loser.no('finish', { task: task.id, outcome: 'done' }, /has it, not you/);
    await won[0].ok('finish', { task: task.id, outcome: 'done' });
    await loser.no('claim', { task: task.id }, /done already/);
  }
  await Promise.all(rivals.slice(2).map((s) => s.end()));
});

test('sessions on two machines race for one task, and still one has it', { timeout: 90_000 }, async () => {
  cat = await b.session('cat-1', 'cat', 'app');
  await until('the two to see each other', async () => (await ann.ok('people')).sessions.some((p) => p.name === 'cat') && (await cat.ok('people')).sessions.some((p) => p.name === 'ann'));
  const held = new Set();
  for (let round = 0; round < 6; round++) {
    const maker = round % 2 ? cat : ann;   // settled on either machine
    const { id } = await maker.ok('add', { title: `far round ${round}` });
    for (const s of [ann, bob, cat]) await until('the task to be there', async () => !(await s.call('task', { task: id })).bad);
    const got = await Promise.all([ann, bob, cat].map((s) => s.call('claim', { task: id })));
    assert.equal(got.filter((x) => !x.bad).length, 1, got.map((x) => x.text).join('\n'));
    const won = [ann, bob, cat][got.findIndex((x) => !x.bad)];
    held.add(won.id);
    for (const s of [ann, cat]) await until('both machines to agree', async () => (await s.ok('task', { task: id })).task.holder?.session === won.id);
    await won.ok('finish', { task: id, outcome: 'released' });
    for (const s of [ann, cat]) await until('it to be open on both', async () => (await s.ok('task', { task: id })).task.state === 'open');
    const next = won === cat ? ann : cat;   // at once, wherever it is settled
    await next.ok('claim', { task: id });
    assert.equal((await next.ok('task', { task: id })).task.holder.session, next.id);
    await next.ok('finish', { task: id, outcome: 'dropped' });
  }
});

test('a message waits until it has been shown, once, and says it approves nothing', { timeout: 90_000 }, async () => {
  await ann.ok('say', { to: 'bob', text: 'the login test is flaky' });
  const hook = (id, who) => a.under(id, who, 'app', ['board', 'hook'], JSON.stringify({ session_id: id, hook_event_name: 'UserPromptSubmit' }));
  assert.deepEqual((await a.api('POST', '/inbox', { project: 'app' })).body.unread.sessions.map((g) => [g.session, g.owner, g.entries[0].by.name, g.entries[0].text]), [['bob-1', 'owner', 'ann', 'the login test is flaky']], 'the owner sees it is unread');
  const said = JSON.parse((await hook('bob-1', 'bob')).out).hookSpecificOutput;
  assert.equal(said.hookEventName, 'UserPromptSubmit');
  assert.match(said.additionalContext, /not permission[\s\S]*From ann[\s\S]*the login test is flaky/);
  assert.equal((await hook('bob-1', 'bob')).out, '');
  assert.equal((await bob.call('inbox')).text, 'Nothing unread.');
  assert.deepEqual((await a.api('POST', '/inbox', { project: 'app' })).body.unread, { sessions: [], tasks: [] });
  // To a session on the other machine, and to one that ends before it reads it.
  await ann.ok('say', { to: 'cat', text: 'over there' });
  await until('it to cross', async () => /over there/.test((await cat.call('inbox')).text));
  dan = await a.session('dan-1', 'dan', 'app');
  await ann.ok('say', { to: 'dan', text: 'before you go' });
  await dan.end();
  dan = await a.session('dan-2', 'dan', 'app');
  assert.match((await dan.call('inbox')).text, /before you go/, 'the one restarted under its name has it');
  await ann.no('say', { to: 'nobody', text: 'x' }, /no such session/);
  // A new conversation in the same process: the tool server follows its new id.
  bob.p.kill('SIGUSR2');
  await until('bob under his new id', async () => (await ann.ok('people')).sessions.some((p) => p.session === 'cleared-bob-1'));
  await ann.ok('say', { to: 'cleared-bob-1', text: 'after a clear' });
  assert.match((await bob.call('inbox')).text, /after a clear/);
});

test('what comes from another machine as the owner\'s is said to be from there, and here it is the owner\'s alone', { timeout: 60_000 }, async () => {
  assert.equal((await a.api('POST', '/say', { to: 'ann-1', text: 'said here' })).status, 200);
  assert.match((await ann.call('inbox')).text, /From the owner, 20[\s\S]*said here/);
  assert.equal((await a.api('POST', '/say', { to: 'cat-1', text: 'said there' })).status, 200);
  const got = await until('it to cross', async () => { const { text } = await cat.call('inbox'); return /said there/.test(text) && text; });
  assert.match(got, /From the owner, as one says, 20[\s\S]*said there/);
  const theirs = async (m, text) => (await m.api('GET', '?limit=500')).body.entries.find((e) => e.text === text).by;
  assert.deepEqual([(await theirs(a, 'said there')).kind, (await theirs(a, 'said there')).via], ['owner', undefined]);
  assert.deepEqual([(await theirs(b, 'said there')).kind, (await theirs(b, 'said there')).via?.name], ['owner', 'one'], 'it stays the owner\'s for Overlook, with who says so');
  // Settled there, the machine asking is the one it says it was, not the one it was settled on.
  const made = (await b.api('POST', '/add', { project: 'app', title: 'b\'s plan', ref: 'plan:b' })).body;
  await until('it to be on both', async () => (await a.api('POST', '/task', { task: made.id })).status === 200);
  const done = await a.api('POST', '/finish', { task: made.id, outcome: 'dropped' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const end = (await b.api('POST', '/task', { task: made.id })).body.entries.at(-1);
  assert.deepEqual([end.kind, end.by.kind, end.by.via?.name, end.by.machine], ['dropped', 'owner', 'one', end.by.via?.id]);
});

test('the owner says who may message whom, across projects too', { timeout: 60_000 }, async () => {
  assert.equal(a.cli('board', 'on', 'lib').status, 0);
  const lib = await a.session('lib-1', 'libby', 'lib');
  await ann.no('say', { to: 'libby', text: 'x' }, /has not let app sessions message libby/);
  assert.equal(a.cli('board', 'on', 'lib', '--may-message', 'app/ann > *').status, 0);
  await ann.ok('say', { to: 'lib/libby', text: 'your types moved' });
  assert.match((await lib.call('inbox')).text, /your types moved/);
  await dan.no('say', { to: 'libby', text: 'x' }, /has not let/);
  await lib.no('say', { to: 'ann', text: 'x' }, /has not let/);
  const { id } = await ann.ok('add', { title: 'only app\'s' });
  await lib.no('claim', { task: id }, /that task is app's/);
  await lib.no('task', { task: id }, /that task is app's/);
  await lib.end();
});

test('a handoff carries what the next one needs, a failed one\'s diagnosis unverified, and a session that ended is taken over from', { timeout: 60_000 }, async () => {
  const { id } = await ann.ok('add', { title: 'fix the parser', detail: 'it drops the last line' });
  await dan.ok('claim', { task: id });
  const ran = await a.under('dan-2', 'dan', 'app', ['board', 'run', id, '--', process.execPath, '-e', 'console.log("API_TOKEN=abcdef123456 \\u001b[31mred\\u001b[0m"); process.exit(3)']);
  assert.equal(ran.code, 3, 'it ends as the command did');
  await dan.no('handoff', { task: id, commands: [], ruledOut: [], open: [], failed: true, commit: 'not one' }, /commit/);
  await dan.ok('handoff', { task: id, commands: [{ cmd: 'npm test', output: '1 failed', ok: false }], ruledOut: ['the tokenizer: its tests pass'], open: ['is \\r\\n meant to work?'], failed: true, diagnosis: 'the reader closes early' });
  const { task, entries } = await ann.ok('task', { task: id });
  assert.equal(task.state, 'open');
  const h = entries.find((e) => e.kind === 'handoff');
  assert.equal(h.request, 'fix the parser\n\nit drops the last line');
  assert.match(h.commit, /^[0-9a-f]{40}$/);
  assert.deepEqual([h.commands, h.ruledOut, h.diagnosis, h.log.session], [[{ cmd: 'npm test', ok: false, output: '1 failed' }], ['the tokenizer: its tests pass'], { text: 'the reader closes early', verified: false }, 'dan-2']);
  const r = entries.find((e) => e.kind === 'result');
  assert.deepEqual([r.ok, r.ran, r.output], [false, true, 'API_TOKEN=[hidden] red\n']);
  await dan.ok('claim', { task: id });
  await dan.end();
  await until('dan to be seen gone', async () => /has ended/.test((await ann.call('claim', { task: id })).text));
  await ann.ok('claim', { task: id, takeover: true });
  assert.equal((await ann.ok('task', { task: id })).entries.at(-1).takeover.name, 'dan');
});

test('a planner\'s task is made once, claimed for the session it started, and every entry read after a cursor', { timeout: 60_000 }, async () => {
  const add = () => a.api('POST', '/add', { project: 'app', title: 'from the plan', ref: 'task:7' }, 'director');
  const [x, y] = await Promise.all([add(), add()]);
  assert.equal(x.status, 200);
  assert.equal(x.body.id, y.body.id);
  assert.equal(x.body.by.kind, 'director');
  assert.equal((await a.api('POST', '/claim', { task: x.body.id, session: 'ann-1' }, 'director')).body.task.holder.name, 'ann');
  await a.api('POST', '/say', { to: 'ann-1', text: 'start with the tests', ref: 'msg:1' }, 'director');
  await a.api('POST', '/say', { to: 'ann-1', text: 'start with the tests', ref: 'msg:1' }, 'director');
  assert.equal((await ann.call('inbox')).text.match(/start with the tests/g).length, 1);
  // Given up with no one on it: its planner ends it, and only its planner, and only a task it planned.
  const given = (await a.api('POST', '/add', { project: 'app', title: 'given up', ref: 'task:8' }, 'director')).body.id;
  const loose = JSON.parse((await ann.call('add', { title: 'a session\'s own' })).text).id;
  const end = (task, outcome) => a.api('POST', '/finish', { task, outcome, note: 'the owner dropped it' }, 'director');
  assert.equal((await end(given, 'released')).status, 409);
  await ann.no('finish', { task: given, outcome: 'dropped' }, /claim it first/);
  assert.equal((await end(loose, 'dropped')).status, 409);
  assert.equal((await end(given, 'dropped')).body.kind, 'dropped');
  assert.equal((await end(given, 'dropped')).status, 409, 'once');
  const all = [];
  let after = '';
  for (;;) {
    const { body } = await a.api('GET', `?limit=20&after=${after}`);
    if (!body.entries.length) break;
    all.push(...body.entries);
    after = body.next;
  }
  assert.equal(new Set(all.map((e) => e.id)).size, all.length);
  assert.ok(all.some((e) => e.ref === 'task:7') && all.some((e) => e.by.name === 'cat'), 'this machine\'s and the other\'s');
  // It is all there after a restart, and off means off again.
  a.proc.kill();
  await new Promise((r) => a.proc.once('exit', r));
  await a.serve();
  assert.equal((await ann.ok('task', { task: x.body.id })).task.holder.session, 'ann-1');
  assert.equal(a.cli('board', 'off', 'app').status, 0);
  await ann.no('tasks', {}, /the board is off for app/);
});

test('`board claude` starts Claude with the board beside all it is given, and leaves the project as it was', { timeout: 60_000 }, async () => {
  const bin = path.join(root, 'path');
  fs.mkdirSync(bin);
  // Says what it was started with, and what its settings held then.
  fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const args = process.argv.slice(2), at = args.indexOf('--settings') + 1;
console.log(JSON.stringify({ args, settings: at && JSON.parse(require('fs').readFileSync(args[at], 'utf8')) }));
process.exit(7);`, { mode: 0o755 });
  const start = (cwd, ...args) => {
    const r = spawnSync(process.execPath, [CLI, 'board', 'claude', ...args], { cwd, encoding: 'utf8', env: { ...a.env, PATH: `${bin}:${a.env.PATH}` } });
    assert.equal(r.status, 7, `it ends as Claude did: ${r.stderr}`);
    return { ...JSON.parse(r.stdout), err: r.stderr };
  };
  const off = start(a.folder('app'), '--model', 'x', 'do it');
  assert.deepEqual(off.args, ['--model', 'x', 'do it']);
  assert.match(off.err, /The board is off for app/);

  const lib = a.folder('lib'), tree = path.join(a.home, 'work', 'elsewhere');
  execFileSync('git', ['-C', lib, 'worktree', 'add', '-q', '-b', 'side', tree]);
  const mcp = path.join(a.data, 'board-mcp.json'), set = path.join(a.data, 'board-settings.json');
  for (const dir of [lib, tree]) {
    const on = start(dir, '-c', 'do it');
    assert.deepEqual(on.args, ['--mcp-config', mcp, '--settings', set, '-c', 'do it']);
    assert.deepEqual(Object.keys(on.settings.hooks), ['SessionStart', 'UserPromptSubmit', 'PostToolUse']);
    assert.deepEqual(on.settings.permissions, { allow: ['mcp__board'] });
    assert.equal(execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' }), '');
  }
  for (const f of [mcp, set]) assert.equal(fs.statSync(f).mode & 0o777, 0o600);

  // Of two --settings Claude Code takes one, so the owner's go in with the hook, and are not left behind.
  const mine = { model: 'm', permissions: { allow: ['Read'], deny: ['WebFetch'] }, hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'mine' }] }], Stop: [] } };
  const file = path.join(root, 'mine.json');
  fs.writeFileSync(file, JSON.stringify(mine));
  for (const given of [['--settings', file], ['--settings', JSON.stringify(mine)], [`--settings=${file}`]]) {
    const both = start(lib, '-p', ...given, 'do it');
    assert.equal(both.args.filter((x) => x.startsWith('--settings')).length, 1);
    assert.deepEqual(both.args.slice(4), ['-p', 'do it']);
    assert.equal(both.settings.model, 'm');
    assert.deepEqual(both.settings.hooks.PostToolUse.map((g) => g.hooks[0].command === 'mine'), [true, false]);
    assert.deepEqual(both.settings.hooks.Stop, []);
    assert.deepEqual(both.settings.permissions, { allow: ['Read', 'mcp__board'], deny: ['WebFetch'] }, 'its own tools allowed, beside what the person said');
  }
  assert.deepEqual(fs.readdirSync(a.data).filter((f) => /^board-settings-/.test(f)), []);

  // What the files name works from anywhere, with none of this on the PATH.
  const { hooks } = JSON.parse(fs.readFileSync(set, 'utf8')), { board } = JSON.parse(fs.readFileSync(mcp, 'utf8')).mcpServers;
  const bare = { HOME: a.home, PATH: '/usr/bin:/bin' };
  const kim = await a.session('kim-1', 'kim', 'lib');
  await a.api('POST', '/say', { to: 'kim-1', text: 'by the hook' });
  const said = spawnSync('sh', ['-c', hooks.PostToolUse[0].hooks[0].command], { env: bare, cwd: root, encoding: 'utf8', input: JSON.stringify({ session_id: 'kim-1', hook_event_name: 'PostToolUse' }) });
  assert.match(said.stdout, /by the hook/);
  await kim.end();
  const served = spawnSync(board.command, board.args, { env: { ...bare, ...board.env }, cwd: root, encoding: 'utf8', input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n' });
  assert.ok(JSON.parse(served.stdout).result.tools.some((x) => x.name === 'claim'));
});
