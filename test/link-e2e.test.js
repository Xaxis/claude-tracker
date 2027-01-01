import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fakeBrowser, fakeOverlook } from '../fakes/overlook.js';
import { canonical } from '../src/signed.js';
import { misfits } from '../fakes/schema.js';

/*
 * A machine linked to Overlook, end to end: the command at a real terminal (a
 * tmux pane), the real tracker, the fake Claude in panes of a tmux server of
 * their own, and a stand-in Overlook that does as the contract says, or lies.
 */
const REPO = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const CLI = path.join(REPO, 'bin', 'cli.js'), FAKE = path.join(REPO, 'fakes', 'claude.js');
const skip = spawnSync('tmux', ['-V']).status !== 0 && 'needs tmux';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ct-linked-')));
const sock = path.join(root, 'tmux.sock');
const PORT = 27957;
const home = path.join(root, 'home'), data = path.join(home, 'data'), prof = path.join(home, '.claude'), dir = path.join(data, 'link');
for (const x of [path.join(prof, 'projects'), path.join(prof, 'sessions'), data, path.join(root, 'bin'), path.join(root, 'tmux-tmp')]) fs.mkdirSync(x, { recursive: true });
fs.writeFileSync(path.join(prof, 'settings.json'), '{}');
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'box-acct', emailAddress: 'MARK-account@example.com' } }));
fs.symlinkSync(process.execPath, path.join(root, 'bin', 'claude'));
// Every connection the tracker opens, by where to.
const calls = path.join(root, 'connects'), watch = path.join(root, 'watch.mjs');
fs.writeFileSync(watch, `import net from 'node:net'; import fs from 'node:fs';
const was = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...a) { const o = Array.isArray(a[0]) ? a[0][0] : a[0]; fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ host: o?.host, port: o?.port, path: o?.path }) + '\\n'); return was.apply(this, a); };
`);
const env0 = { ...process.env, NO_COLOR: '1' };
for (const k of Object.keys(env0)) if (/^(CLAUDE|TMUX|OVERLOOK|BOARD|CODEX)/.test(k)) delete env0[k];
Object.assign(env0, { TMUX_TMPDIR: path.join(root, 'tmux-tmp'), HOME: home, CLAUDE_TRACKER_DIR: data, CLAUDE_TRACKER_NOTIFY: '0', PS1: '$ ', CODEX_HOME: path.join(home, '.codex') });
const env = { ...env0, CLAUDE_TRACKER_PANES_MS: '250', CLAUDE_TRACKER_LINK_MS: '100', CLAUDE_TRACKER_LINK_CALL_MS: '2000', CLAUDE_TRACKER_DIRECTOR_LAUNCH_S: '8,60',
  NODE_OPTIONS: `--import ${watch}`,
  CLAUDE_TRACKER_LAUNCH: `'${path.join(root, 'bin', 'claude')}' '${FAKE}' '${prof}' "$('${process.execPath}' -p 'crypto.randomUUID()')" "$PWD"`,
  BOX_GPU_DIR: path.join(home, 'gpu'), BOX_HEAVY_DIR: path.join(home, 'heavy'), BOX_GPU_STATE: path.join(home, 'gs'), BOX_PRIORITY_FILE: path.join(home, 'p.json') };
const tmux = (...a) => spawnSync('tmux', ['-S', sock, '-f', '/dev/null', ...a], { encoding: 'utf8', env: env0 });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 30_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err; }
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}\n${log.slice(-3000)}`);
}
let proc, log = '', O, pat, elsewhere;
process.on('exit', () => { proc?.kill('SIGKILL'); tmux('kill-server'); fs.rmSync(root, { recursive: true, force: true }); });
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => process.exit(1));
async function serve() {
  proc = spawn(process.execPath, [CLI, 'serve', '--no-tui', '--port', String(PORT)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [proc.stdout, proc.stderr]) s.on('data', (b) => { log += b; });
  await until('the tracker', async () => (await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok);
}
const crash = () => new Promise((r) => { if (proc.exitCode !== null || proc.signalCode) return r(); proc.once('exit', r); proc.kill('SIGKILL'); return undefined; });
const owner = async (method, p, body) => (await fetch(`http://127.0.0.1:${PORT}/api/director${p}`, { method, headers: { authorization: `Bearer ${fs.readFileSync(path.join(data, 'owner.key'), 'utf8').trim()}` }, body: body && JSON.stringify(body) })).json();

/** A command run by a program. Not waited for with the process held up: Overlook answers from it. */
const cli = (args, more = {}) => new Promise((resolve) => {
  const p = spawn(process.execPath, [CLI, ...args], { env: { ...env0, ...more }, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  for (const o of [p.stdout, p.stderr]) o.on('data', (d) => { text += d; });
  p.on('close', (code) => resolve({ code, text }));
});
/** A command run at a terminal of its own; `text()` is all it has shown. */
let n = 0;
function terminal(...args) {
  const name = `t${++n}`;
  tmux('new-session', '-d', '-s', name, '-x', '200', '-y', '50', `'${process.execPath}' '${CLI}' ${args.map((a) => `'${a}'`).join(' ')}; echo "ended $?"; sleep 600`);
  const text = () => tmux('capture-pane', '-p', '-J', '-t', `=${name}:`).stdout;
  return { text, sees: (re) => until(`the terminal to say ${re}`, () => re.test(text()) && text()).catch((err) => { throw new Error(`${err.message}\n${text()}`); }), type: (s) => tmux('send-keys', '-t', `=${name}:`, s, 'Enter') };
}
/** One at a terminal that asks nothing: all it said. The tests may themselves run in an agent's session, where these refuse. */
const ran = (...args) => terminal(...args).sees(/ended \d/);
const transcript = (cwd, id) => { try { return fs.readFileSync(path.join(prof, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
const typed = (cwd, id) => transcript(cwd, id).filter((e) => e.origin?.kind === 'human').map((e) => e.message.content);
function session(name, cwd) {
  const id = crypto.randomUUID();
  fs.mkdirSync(cwd, { recursive: true });
  tmux('new-session', '-d', '-s', name, '-x', '120', '-y', '40', '-c', cwd, 'sh');
  tmux('send-keys', '-t', name, '-l', `'${process.execPath}' '${FAKE}' '${prof}' ${id} '${cwd}'`);
  tmux('send-keys', '-t', name, 'Enter');
  return id;
}
const answered = (it, ms) => until('an answer', () => O.answerTo(it), ms);
const said = async (it, ms) => { const { id, ...a } = await answered(it, ms); return a; };
const shown = (id) => O.now.sessions?.find((s) => s.id === id);
const t = { opts: { skip, timeout: 180_000 } };

test.before(async () => {
  O = await fakeOverlook();
  pat = fakeBrowser();
  O.browsers.push(pat);
  // Another host, which must never hear a thing.
  const heard = [];
  const server = http.createServer((req, res) => { heard.push(req.headers); res.end('{}'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  elsewhere = { heard, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
});
test.after(async () => { await crash(); tmux('kill-server'); await O.close(); elsewhere.close(); });

test('with nothing linked, the tracker calls nobody and writes nothing of it', t.opts, async () => {
  t.cwd = path.join(home, 'Projects', 'MARK-folder');
  t.id = session('MARK-tmux', t.cwd);
  await serve();
  await until('its session', async () => (await owner('GET', '/sessions')).sessions?.some((s) => s.id === t.id));
  await sleep(3000);
  const went = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  // Only its own port, looked at as it starts.
  assert.deepEqual(went.filter((c) => c.path || !['127.0.0.1', 'localhost'].includes(c.host) || Number(c.port) !== PORT), []);
  assert.equal(fs.existsSync(dir), false);
  assert.match((await cli(['link', '--status'])).text, /not linked to Overlook: nothing is sent/);
  assert.match((await cli(['unlink'])).text, /not linked/);
});

test('whatever lets someone in is for a person at a terminal, not an agent', t.opts, async () => {
  for (const args of [['link', pat.id, '--to', O.url], ['link', '--allow', pat.id]]) {
    const r = await cli(args, { CLAUDECODE: '1' });
    assert.equal(r.code, 1);
    assert.match(r.text, /not for an agent/);
  }
  assert.match(await ran('link', pat.id, '--to', 'http://example.com'), /only an https/);
  assert.match(await ran('link', 'nonsense'), /not a key's id/);
  assert.equal(O.asked.length, 0);
});

test('an answer that is not what the browser in the line signed connects nothing', t.opts, async () => {
  const mallory = fakeBrowser('Chrome on Linux');
  const lies = {
    'another key, which signed it all': () => { O.approve(mallory, { key: pat.id }); },
    'another key, shown as the right one': () => { O.approve(mallory, { key: pat.id }); O.request.by = { ...mallory, id: pat.id }; },
    'the right key, and a signature of another': () => { O.approve(mallory, { key: pat.id }); O.request.by = pat; },
    'another workspace\'s name on it': () => { O.approve(pat, { workspace: crypto.randomUUID() }); },
    'another machine\'s statement': () => { O.approve(pat, { machine: crypto.randomUUID() }); },
    'another code': () => { O.approve(pat, { code: 'XXXX-XXXX' }); },
    'another secret': () => { O.approve(pat, { claim: 'a'.repeat(64) }); },
    'another machine\'s key': () => { O.approve(pat, { machineKey: mallory.publicKey }); },
    'a field more': () => { O.approve(pat, { also: 1 }); },
    'the statement altered after signing': () => { O.approve(pat); O.request.signed = O.request.signed.replace('"v":1', '"v":2'); },
  };
  for (const [what, lie] of Object.entries(lies)) {
    O.request = null;
    const at = terminal('link', pat.id, '--to', O.url);
    await at.sees(/BKTR-WQZM/);
    lie();
    const text = await at.sees(/ended 1/);
    assert.match(text, /not what the browser in your line signed/, what);
    assert.doesNotMatch(text, /y\/N/, what);
    assert.equal(fs.existsSync(path.join(dir, 'machine.json')), false, what);
    assert.equal(fs.existsSync(path.join(dir, 'keys')), false, what);
    assert.equal(O.token, null, `${what}: and the token it was given is ended`);
  }
});

test('the code is shown, the workspace and who approved are named, and no is no', t.opts, async () => {
  O.request = null;
  const at = terminal('link', pat.id, '--to', O.url);
  await at.sees(/BKTR-WQZM/);
  O.request.problem = 'The Free plan connects 1 machine.';
  await at.sees(/The Free plan connects 1 machine/);
  O.approve();
  const text = await at.sees(/\[y\/N\]/);
  assert.match(text, /Workspace:\s+Acme/);
  assert.match(text, /Approved by:\s+pat@example\.com/);
  assert.ok(text.includes(pat.letters));
  assert.equal(fs.existsSync(dir), false, 'nothing is kept before the answer');
  at.type('n');
  await at.sees(/not connected/);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(O.token, null);
  // Refused there.
  O.request = null;
  const again = terminal('link', pat.id, '--to', O.url);
  await again.sees(/BKTR-WQZM/);
  O.request.refused = true;
  assert.match(await again.sees(/ended 1/), /refused in Overlook/);
});

test('yes links it: what is kept is this user\'s alone, and it reports', t.opts, async () => {
  O.request = null;
  const at = terminal('link', pat.id, '--to', O.url);
  await at.sees(/BKTR-WQZM/);
  O.approve();
  await at.sees(/\[y\/N\]/);
  at.type('y');
  t.linked = await at.sees(/ended 0/);
  assert.match(t.linked, /Connected to Acme/);
  const files = fs.readdirSync(dir, { recursive: true }).map((f) => path.join(dir, f));
  assert.ok(files.length >= 4);
  for (const f of [dir, ...files]) { const s = fs.statSync(f); assert.equal(s.mode & 0o777, s.isDirectory() ? 0o700 : 0o600, f); }
  assert.ok(!files.some((f) => fs.statSync(f).isFile() && fs.readFileSync(f, 'utf8').includes(O.asked.find((a) => a.name === 'POST /link/claim' && a.body.id === O.request.id).body.secret)), 'the secret is not kept');
  const s = await until('its session to be told', () => shown(t.id));
  assert.equal(s.state, 'idle');
  assert.equal(s.cwd, t.cwd);
  assert.deepEqual(O.now.keys, [{ id: pat.id, may: ['answer', 'run', 'settings', 'approve'] }]);
  assert.equal(O.now.level, 'conversation');
  await until('its folders', () => O.now.checkouts);
  assert.deepEqual(O.now.checkouts, ['MARK-folder']);
  assert.match(await ran('link', pat.id, '--to', O.url), /linked already, to Acme/);
  const text = (await cli(['link', '--status'])).text;
  for (const re of [/Linked to Acme/, /Last reached 2/, /"conversation"/, new RegExp(pat.letters), /Overlook itself can't type/, /claude-tracker unlink/]) assert.match(text, re);
});

test('a browser sees, types into, answers, starts and stops sessions', t.opts, async () => {
  const on = { session: t.id };
  assert.deepEqual(await said(O.send('ping')), { outcome: 'done', result: {} });
  assert.deepEqual(await said(O.send('type', { ...on, args: { text: 'MARK-prompt é 漢 "q"' } })), { outcome: 'done', result: { sent: true } });
  assert.deepEqual(typed(t.cwd, t.id), ['MARK-prompt é 漢 "q"']);
  // Open on someone's page: its turns go too.
  O.watching = { ...O.watching, focused: [t.id] };
  const turn = await until('its turn', () => O.now.turns?.find((x) => x.id === t.id)?.turns.find((x) => x.answer && x.done));
  assert.equal(turn.prompt, 'MARK-prompt é 漢 "q"');
  assert.match(turn.answer, /echo: MARK-prompt/);

  await said(O.send('type', { ...on, args: { text: 'ASK to go on' } }));
  const waiting = await until('its question', () => shown(t.id)?.waiting?.choices.length && shown(t.id).waiting);
  assert.match(waiting.title, /proceed/);
  assert.deepEqual(waiting.choices, [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }]);
  // As the local API: nothing typed answers a question.
  const held = await said(O.send('type', { ...on, args: { text: 'not an answer' } }));
  assert.equal(held.outcome, 'failed');
  assert.match(held.error, /asking something/);
  const none = await said(O.send('choice', { ...on, args: { choice: 7 } }));
  assert.match(none.error, /has 2 choices/);
  assert.deepEqual(await said(O.send('choice', { ...on, args: { choice: 1 } })), { outcome: 'done', result: {} });
  await until('it to go on', () => JSON.stringify(transcript(t.cwd, t.id)).includes('approved'));
  await until('it to be said idle', () => shown(t.id)?.state === 'idle');

  assert.equal((await said(O.send('input', { ...on, args: { seq: [{ text: 'by hand' }, { keys: ['enter'] }] } }))).outcome, 'done');
  await until('what was typed by hand', () => typed(t.cwd, t.id).includes('by hand'));
  await until('idle', () => shown(t.id)?.state === 'idle');
  assert.equal((await said(O.send('command', { ...on, args: { name: 'compact' } }))).outcome, 'done');
  await until('the command', () => typed(t.cwd, t.id).some((x) => x.includes('/compact')));
  assert.match((await said(O.send('keys', { ...on, args: { keys: ['ctrl-c'] } }))).error, /./);
  assert.equal((await said(O.send('keys', { ...on, args: { keys: ['esc'] } }))).outcome, 'done');

  // Started, by a folder's name.
  const other = path.join(home, 'Projects', 'site');
  fs.mkdirSync(other, { recursive: true });
  const made = await said(O.send('start', { args: { cwd: 'site', prompt: 'hello there' } }), 40_000);
  assert.equal(made.outcome, 'done', made.error);
  await until('it listed', () => shown(made.result.session));
  await until('its first message', () => typed(other, made.result.session).includes('hello there'));
  await until('idle', () => shown(made.result.session)?.state === 'idle');
  assert.equal((await said(O.send('stop', { session: made.result.session }))).outcome, 'done');
  await until('it gone', () => !shown(made.result.session));
  assert.deepEqual(await said(O.send('type', { session: made.result.session, args: { text: 'x' } })), { outcome: 'refused', reason: 'unknown_session' });

  // One that asks before it starts is said to, and answered.
  const asks = path.join(home, 'Projects', 'new-one');
  fs.mkdirSync(asks);
  fs.writeFileSync(path.join(asks, '.fake-start'), JSON.stringify({ then: 'ask' }));
  const stuck = await said(O.send('start', { args: { cwd: asks } }), 40_000);
  const { pane, tmux: where, asks: q } = stuck.result;
  assert.equal(stuck.outcome, 'done');
  assert.match(pane, /^%\d+$/);
  assert.equal(where, 'new-one');
  assert.match(q.text, /Is this a project you trust/);
  assert.deepEqual(q.choices, [{ key: '1', label: 'Yes, I trust this folder' }, { key: '2', label: 'No, exit' }]);
  assert.match((await said(O.send('answer_start', { args: { pane, choice: 2 } }))).error, /ended before it started/);
  const again = await said(O.send('start', { args: { cwd: asks } }), 40_000);
  const up = await said(O.send('answer_start', { args: { pane: again.result.pane, choice: 1 } }), 40_000);
  assert.equal(up.outcome, 'done', up.error);
  await until('it listed', () => shown(up.result.session));
  assert.equal((await said(O.send('stop', { session: up.result.session }))).outcome, 'done');
  assert.match((await said(O.send('start', { args: { cwd: 'nowhere-at-all' } }))).error, /no folder called nowhere-at-all/);
});

test('who asked is kept here, with their letters, and never what was typed', t.opts, async () => {
  const log_ = fs.readFileSync(path.join(dir, 'asked.log'), 'utf8');
  const e = log_.trim().split('\n').map((l) => JSON.parse(l)).find((x) => x.action === 'type');
  assert.deepEqual({ ...e, at: 0 }, { at: 0, person: 'pat@example.com', letters: pat.letters, action: 'type', session: t.id, outcome: 'done' });
  assert.doesNotMatch(log_ + log, /MARK-prompt|hello there|by hand/);
  assert.match((await cli(['link', '--status'])).text, new RegExp(`pat@example.com \\(${pat.letters}\\)  start  failed`));
});

test('the board and fallback are set by a browser as by the owner, with the same refusals', t.opts, async () => {
  assert.equal((await said(O.send('board', { args: { project: 'MARK-folder', on: true } }))).outcome, 'done');
  assert.ok((await owner('GET', '/board/settings')).projects['MARK-folder'].on);
  await until('the board\'s setting told', () => O.now.boardSettings?.['MARK-folder']);
  // One that came by syncing, from another machine: that one's to tell.
  const db = new DatabaseSync(path.join(data, 'tracker.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  db.prepare("INSERT INTO board_entries (id, at, seq, project, task, kind, by_kind, machine, doc) VALUES ('peer:1', ?, 1, 'MARK-folder', 'peer:1', 'task', 'owner', 'peer', ?)").run(Date.now(), JSON.stringify({ title: 'MARK-peer' }));
  db.close();
  const task = await owner('POST', '/board/add', { project: 'MARK-folder', title: 'MARK-task' });
  await until('the task told', () => O.board.some((e) => e.id === task.id && e.title === 'MARK-task'));
  await sleep(600);
  assert.equal(O.board.filter((e) => e.id === task.id).length, 1, 'once');
  assert.deepEqual(O.board.filter((e) => e.id.startsWith('peer')), []);
  assert.equal((await said(O.send('board', { args: { project: 'MARK-folder', on: false } }))).outcome, 'done');
  // Codex is not here, so it can't be chosen, by anyone.
  const r = await said(O.send('fallback', { args: { mode: 'auto', provider: 'codex', model: 'gpt-5' } }));
  assert.equal(r.outcome, 'failed');
  assert.equal(r.error.slice(0, 40), (await owner('POST', '/fallback', { mode: 'auto', provider: 'codex', model: 'gpt-5' })).error.slice(0, 40));
  assert.equal((await said(O.send('fallback', { args: { mode: 'off' } }))).outcome, 'done');
  assert.match((await said(O.send('fallback_move', { args: { id: 'abcdef012345', move: true } }))).error, /no such move/);
});

test('planted, altered, repeated and misdirected commands do nothing', t.opts, async () => {
  const on = { session: t.id }, rm = { ...on, args: { text: 'rm -rf everything' } };
  const mallory = fakeBrowser();
  O.browsers.push(mallory);   // it waits to be let in, as Overlook says
  const no = async (it, reason, what) => assert.deepEqual(await said(it), { outcome: 'refused', reason }, what);
  await no(O.send('type', { ...rm, by: mallory }), 'unknown_key', 'a browser that only waits');
  await no(O.send('type', { ...rm, by: mallory, over: { key: pat.id } }), 'bad_signature', 'in another\'s name');
  await no(O.send('type', { ...rm, over: { machine: crypto.randomUUID() } }), 'wrong_machine');
  await no(O.send('type', { ...rm, over: { workspace: crypto.randomUUID() } }), 'wrong_workspace');
  await no(O.send('type', { ...rm, over: { expiresAt: Date.now() - 61_000 } }), 'expired');
  await no(O.send('type', { ...rm, over: { expiresAt: Date.now() + 240_000 } }), 'too_far_ahead');
  await no(O.send('shell', { args: { cmd: 'x' } }), 'not_allowed');
  // Signed words put under another command, and words changed after signing.
  const good = O.send('ping');
  const { signature, signed } = good;
  await said(good);
  const c = JSON.parse(signed);
  const id = crypto.randomUUID();
  O.queue.push({ id, signed: canonical({ ...c, id, action: 'type', session: t.id, args: rm.args, nonce: 'B'.repeat(22) }), signature });
  await no({ id }, 'bad_signature');
  const id2 = crypto.randomUUID();
  O.queue.push({ id: id2, signed, signature });
  await no({ id: id2 }, 'malformed', 'handed over as another');
  // The very same again, as if its answer never came: the same answer, and done once.
  const once = O.send('type', { ...on, args: { text: 'only once' } });
  const first = await said(once);
  O.answers = O.answers.filter((a) => a.id !== once.id);
  O.queue.push(once);
  assert.deepEqual(await said(once), first);
  // And the number in another command of the same browser.
  await no(O.send('type', { ...rm, over: { nonce: JSON.parse(once.signed).nonce } }), 'replayed');
  for (const junk of [null, 7, {}, { id: 'x' }, { id: '../../unlink', signed, signature }]) O.queue.push(junk);
  await said(O.send('ping'));
  O.queue = [];
  assert.deepEqual(typed(t.cwd, t.id).filter((x) => /rm -rf|only once/.test(x)), ['only once']);
  O.browsers.pop();
});

test('a browser is let in by one that may, and does what it was given', t.opts, async () => {
  const phone = fakeBrowser('Safari on iOS');
  O.browsers.push(phone);
  const args = { key: phone.id, publicKey: phone.publicKey, label: phone.label, person: phone.person, may: ['answer'] };
  assert.equal((await said(O.send('key.approve', { args }))).outcome, 'done');
  await until('it told', () => O.now.keys.some((k) => k.id === phone.id));
  assert.equal((await said(O.send('ping', { by: phone }))).outcome, 'done');
  assert.deepEqual(await said(O.send('stop', { by: phone, session: t.id })), { outcome: 'refused', reason: 'not_allowed' });
  const friend = fakeBrowser();
  assert.deepEqual(await said(O.send('key.approve', { by: phone, args: { ...args, key: friend.id, publicKey: friend.publicKey } })), { outcome: 'refused', reason: 'not_allowed' });
  // Removed in Overlook: dropped here on its word, since that lets nobody in.
  O.browsers.pop();
  O.ended = [phone.id];
  await until('it dropped', () => !O.now.keys.some((k) => k.id === phone.id));
  assert.deepEqual(await said(O.send('ping', { by: phone })), { outcome: 'refused', reason: 'unknown_key' });
  O.ended = [];
});

test('another browser is let in at the machine, only if its key has the id asked for', t.opts, async () => {
  const laptop = fakeBrowser('Firefox on Linux', 'sam@example.com'), mallory = fakeBrowser('Firefox on Linux', 'sam@example.com');
  O.browsers.push(laptop);
  assert.match(await ran('link', '--allow', fakeBrowser().id), /no browser with that key is waiting/);
  O.lie = (name, a) => { if (name === 'GET /work') for (const b of a.body.browsers.waiting) if (b.id === laptop.id) b.publicKey = mallory.publicKey; };
  assert.match(await ran('link', '--allow', laptop.id), /no browser with that key is waiting/, 'another key under its id');
  O.lie = null;
  const no = terminal('link', '--allow', laptop.id);
  assert.ok((await no.sees(/\[y\/N\]/)).includes(laptop.letters));
  no.type('');
  await no.sees(/not let in/);
  assert.equal(fs.existsSync(path.join(dir, 'keys', `${laptop.id}.json`)), false);
  const yes = terminal('link', '--allow', laptop.id, '--may', 'answer');
  await yes.sees(/\[y\/N\]/);
  yes.type('y');
  await yes.sees(/Let in\./);
  assert.equal((await said(O.send('ping', { by: laptop }))).outcome, 'done');
  assert.deepEqual(await said(O.send('stop', { by: laptop, session: t.id })), { outcome: 'refused', reason: 'not_allowed' });
  assert.match((await cli(['link', '--remove', laptop.letters])).text, /no longer obeyed/);
  assert.deepEqual(await said(O.send('ping', { by: laptop })), { outcome: 'refused', reason: 'unknown_key' });
  O.browsers.pop();
});

test('a browser removed while what it asked waits its turn is not obeyed', t.opts, async () => {
  const tablet = fakeBrowser('Safari on iPadOS');
  O.browsers.push(tablet);
  assert.equal((await said(O.send('key.approve', { args: { key: tablet.id, publicKey: tablet.publicKey, label: tablet.label, person: tablet.person, may: ['run'] } }))).outcome, 'done');
  const [slowly, after] = ['slowly', 'after-it'].map((d) => path.join(home, 'Projects', d));
  for (const d of [slowly, after]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(slowly, '.fake-start'), JSON.stringify({ after: 4000 }));
  const first = O.send('start', { args: { cwd: slowly } }), second = O.send('start', { by: tablet, args: { cwd: after } });
  await until('the second taken', () => fs.existsSync(path.join(dir, 'used', JSON.parse(second.signed).nonce)));
  assert.equal(O.answerTo(first), null, 'the first is still at it');
  await cli(['link', '--remove', tablet.letters]);
  assert.deepEqual(await said(second), { outcome: 'refused', reason: 'unknown_key' });
  const made = await said(first);
  assert.equal(made.outcome, 'done', made.error);
  await said(O.send('stop', { session: made.result.session }));
  assert.equal(tmux('has-session', '-t', '=after-it').status, 1);
  O.browsers.pop();
});

test('a number used is used after a crash, and so is the list', t.opts, async () => {
  const it = O.send('type', { session: t.id, args: { text: 'before the crash' } });
  await said(it);
  await crash();
  O.answers = O.answers.filter((a) => a.id !== it.id);
  O.queue.push(it);
  // One whose number was kept, and the tracker gone before it was done.
  const half = O.send('type', { session: t.id, args: { text: 'half done' } });
  fs.writeFileSync(path.join(dir, 'used', JSON.parse(half.signed).nonce), '');
  await serve();
  assert.deepEqual(await said(it), { outcome: 'refused', reason: 'replayed' });
  assert.deepEqual(await said(half), { outcome: 'refused', reason: 'replayed' });
  assert.equal((await said(O.send('ping'))).outcome, 'done');
  assert.deepEqual(typed(t.cwd, t.id).filter((x) => /crash|half/.test(x)), ['before the crash']);
});

test('a number that can\'t be kept is a command not done', { ...t.opts, skip: skip || (process.getuid?.() === 0 && 'root writes anywhere') }, async () => {
  fs.chmodSync(path.join(dir, 'used'), 0o500);
  try {
    const r = await said(O.send('type', { session: t.id, args: { text: 'never noted' } }));
    assert.equal(r.outcome, 'failed');
    assert.match(r.error, /could not note it down/);
  } finally { fs.chmodSync(path.join(dir, 'used'), 0o700); }
  assert.ok(!typed(t.cwd, t.id).includes('never noted'));
});

test('at "state", nothing said or shown leaves, and Overlook is told the level', t.opts, async () => {
  assert.equal((await cli(['link', '--level', 'state'], { CLAUDECODE: '1' })).code, 0, 'less may be let out by anyone');
  await until('the level', () => O.states.at(-1).level === 'state');
  const from = O.asked.length;
  await said(O.send('type', { session: t.id, args: { text: 'ASK MARK-asked' } }));
  await until('it waiting', () => shown(t.id)?.state === 'waiting');
  const r = await said(O.send('type', { session: t.id, args: { text: 'x' } }));
  assert.deepEqual(r, { outcome: 'failed' }, 'why may quote the screen');
  await said(O.send('choice', { session: t.id, args: { choice: 2 } }));
  const q = await said(O.send('start', { args: { cwd: path.join(home, 'Projects', 'new-one') } }), 40_000);
  assert.deepEqual(q, { outcome: 'done', result: { asks: null } });
  O.watching = { ...O.watching, panels: true };
  O.jobs = [{ id: 'job_aa', kind: 'find_deploy', commit: 'a'.repeat(40), deploys: [] }];
  await sleep(1500);
  const sent = JSON.stringify(O.asked.slice(from).map((a) => a.body));
  assert.deepEqual([...new Set(sent.match(/MARK-\w+/g))], ['MARK-folder']);
  assert.ok(!sent.includes(home), 'nor where anything is');
  assert.deepEqual(Object.keys(O.states.at(-1)).filter((k) => !['level', 'name', 'versions', 'keys', 'sessions'].includes(k)), []);
  assert.equal(O.answers.some((a) => a.id === 'job_aa'), false);
  O.jobs = [];
  assert.match((await cli(['link', '--level', 'conversation'], { CLAUDECODE: '1' })).text, /not for an agent/);
  assert.match(await ran('link', '--level', 'conversation'), /ended 0/);
  await until('the rest again', () => O.states.at(-1).level === 'conversation' && O.now.checkouts);
  // Someone looks at the machine's page: what uses it, and its accounts with no name.
  const p = await until('the panels', () => O.now.panels);
  assert.equal(p.machines[0].here, true);
  assert.ok(p.machines[0].cpu.cores > 0);
  assert.deepEqual(p.accounts.map((a) => a.label), ['Account 1']);
  O.watching = { ...O.watching, panels: false };
  await sleep(1500);
  const told = O.states.length;
  await said(O.send('ping'));
  await sleep(1000);
  assert.ok(O.states.slice(told).every((x) => !x.panels), 'only while it is looked at');
  // What no level lets out.
  const all = JSON.stringify(O.asked.map((a) => a.body));
  assert.ok(all.includes('MARK-prompt'));
  for (const never of ['MARK-account', sock, 'owner.key', fs.readFileSync(path.join(data, 'owner.key'), 'utf8').trim()]) assert.ok(!all.includes(never), never);
});

test('Overlook\'s own jobs are looked up in git here, and nothing else of them is done', t.opts, async () => {
  const shop = path.join(home, 'Projects', 'shop');
  fs.mkdirSync(shop);
  const git = (...a) => execFileSync('git', ['-C', shop, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git('init', '-q');
  const [a, b] = ['one', 'two'].map((m) => { git('commit', '-q', '--allow-empty', '-m', m); return git('rev-parse', 'HEAD'); });
  await crash();   // it looks for folders once a minute
  const id = crypto.randomUUID();
  O.folders = [{ project: id, slug: 'shop', name: 'Shop', folder: null }, { project: crypto.randomUUID(), slug: '../../etc', name: 'x', folder: null }];
  await serve();
  const deploys = [{ id: 'd1', commit: a, at: 1 }, { id: 'd2', commit: b, at: 2 }];
  O.jobs = [{ id: 'job_1', kind: 'find_deploy', commit: b, repo: 'acme/shop', checkout: 'shop', deploys }, { id: 'job_2', kind: 'find_deploy', commit: '--help', checkout: 'shop', deploys },
    { id: 'job_3', kind: 'run', command: 'touch x' }, { id: '../unlink', kind: 'find_deploy', commit: b, deploys }];
  assert.deepEqual(await said({ id: 'job_1' }), { outcome: 'done', deploy: 'd2' });
  assert.deepEqual(await said({ id: 'job_2' }), { outcome: 'failed' });
  assert.deepEqual(O.jobs.map((j) => j.id), ['job_3', '../unlink']);
  // Turned away by something in front of Overlook: that is not the end of the link.
  O.lie = (name) => (name === 'POST /work/job_4' ? { status: 401, body: { error: 'signed_out', message: 'Sign in first.' } } : null);
  O.jobs = [{ ...O.jobs[0], id: 'job_4', kind: 'find_deploy', commit: a, checkout: 'shop', deploys }];
  const tries = () => O.asked.filter((x) => x.name === 'POST /work/job_4').length;
  await until('it turned away', tries);
  assert.equal((await said(O.send('ping'))).outcome, 'done');
  await sleep(2500);
  assert.equal(tries(), 1);
  O.lie = null;
  O.jobs = [];
  assert.deepEqual((await until('its folder found', () => O.states.find((s) => s.folders))).folders, [{ project: id, folder: shop }]);
  O.folders = [];
});

test('a nudge over a websocket has it ask at once, and without one it asks all the same', t.opts, async (x) => {
  // As Supabase Realtime: joined by topic, then told.
  const got = [];
  let socket = null;
  const rt = http.createServer();
  x.after(() => { O.nudge = null; O.everySeconds = 30; socket?.destroy(); rt.closeAllConnections(); rt.close(); });
  rt.on('upgrade', (req, s) => {
    socket = s;
    got.push({ url: req.url, headers: req.headers });
    s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')}\r\n\r\n`);
    s.on('data', (d) => {
      const len = d[1] & 127, at = len === 126 ? 4 : 2, mask = d.subarray(at, at + 4);
      got.push(Buffer.from(d.subarray(at + 4).map((x, i) => x ^ mask[i % 4])).toString());
    });
    s.on('error', () => {});
  });
  await new Promise((r) => rt.listen(0, '127.0.0.1', r));
  O.nudge = { url: `http://127.0.0.1:${rt.address().port}/realtime/v1`, apikey: 'public', channel: 'm-random', event: 'nudge' };
  const join = JSON.parse(await until('it to join', () => got.find((g) => typeof g === 'string' && g.includes('phx_join'))));
  assert.equal(join.topic, 'realtime:m-random');
  assert.equal(got[0].url, '/realtime/v1/websocket?apikey=public&vsn=1.0.0');
  assert.ok(!JSON.stringify(got).includes(O.token), 'the token is not for there');
  const tell = (m) => { const b = Buffer.from(JSON.stringify(m)); socket.write(Buffer.concat([Buffer.from([0x81, b.length]), b])); };
  const works = () => O.asked.filter((a) => a.name === 'GET /work').length;
  const nudge = () => tell({ topic: 'realtime:m-random', event: 'broadcast', payload: { event: 'nudge', type: 'broadcast', payload: {} } });
  O.everySeconds = 300;   // ten seconds, at this pace
  await sleep(1500);
  const before = works();
  const it = O.send('ping');
  await sleep(1200);
  assert.equal(O.answerTo(it), null, 'not asked for yet by itself');
  nudge();
  await answered(it, 1500);
  // However many come, one ask a second.
  for (let i = 0; i < 50; i++) { nudge(); await sleep(30); }
  assert.ok(works() - before <= 4, `${works() - before} asks for 51 nudges`);
  O.everySeconds = 30;
  nudge();
  await sleep(1200);
  O.nudge = null;
  assert.equal((await said(O.send('ping'))).outcome, 'done');
});

test('an Overlook that is slow, huge, broken or points elsewhere gets no more than asked again, later', t.opts, async () => {
  const s = () => JSON.parse(fs.readFileSync(path.join(dir, 'seen.json'), 'utf8'));
  const lies = {
    'answers from somewhere else': () => ({ status: 307, headers: { location: `${elsewhere.url}/api/machine/v1/work` }, body: {} }),
    'too large': () => ({ status: 200, stream: (res) => { const b = Buffer.alloc(1 << 20, 32); const go = () => { while (!res.destroyed && res.write(b)); }; res.on('drain', go); res.on('error', () => {}); go(); } }),
    'did not answer in time': (a) => ({ ...a, after: 4000 }),
    'Overlook answered': () => ({ status: 200, raw: '<html>' }),
    'on its side': () => ({ status: 500, body: { error: 'internal', message: 'Something went wrong on its side \x1b[31m.' } }),
  };
  for (const [why, lie] of Object.entries(lies)) {
    O.lie = (_, a) => lie(a);
    await until(why, () => s().error?.includes(why));
    assert.ok(!s().error.includes('\x1b'));
    O.lie = null;
    assert.equal((await said(O.send('ping'))).outcome, 'done', `after: ${why}`);
    await until('it to be well', () => s().error === null);
  }
  assert.deepEqual(elsewhere.heard, [], 'nothing went to another host');
  // Told to wait, it waits, whatever there is to do.
  O.lie = () => ({ status: 429, body: { error: 'slow_down', message: 'Too many calls', retryAfter: 2 } });
  await until('it told', () => s().error?.includes('Too many'));
  await sleep(300);
  const from = O.asked.length;
  await sleep(1200);
  assert.equal(O.asked.length, from);
  O.lie = null;
  assert.equal((await said(O.send('ping'))).outcome, 'done');
});

test('a report Overlook will not take does not hold up what is asked', t.opts, async () => {
  const mark = O.asked.length;
  O.lie = (name) => (name === 'POST /state' ? { status: 400, body: { error: 'invalid', message: 'sessions: too odd' } } : null);
  await said(O.send('ping'));   // after something is done, it tells at once
  await until('reports refused', () => O.asked.slice(mark).filter((a) => a.name === 'POST /state').length > 2);
  assert.deepEqual(await said(O.send('ping')), { outcome: 'done', result: {} });
  const r = await until('it said', async () => { const { text } = await cli(['link', '--status']); return /last report was not sent or not taken: sessions: too odd/.test(text) && text; });
  assert.doesNotMatch(r, /Not reached since/);
  O.lie = null;
  await until('it told again', async () => !/last report/.test((await cli(['link', '--status'])).text));
});

test('a token ended stops it for good, and leaves the sessions alone', t.opts, async () => {
  const token = O.token;
  O.token = null;
  await until('it to stop', () => fs.existsSync(path.join(dir, 'ended.json')));
  await sleep(300);
  O.token = token;   // even should it be good again
  const from = O.asked.length, it = O.send('type', { session: t.id, args: { text: 'after the end' } });
  await sleep(1500);
  assert.equal(O.asked.length, from);
  assert.ok((await owner('GET', '/sessions')).sessions.some((s) => s.id === t.id));
  assert.match((await cli(['link', '--status'])).text, /Ended by Overlook .*This machine was disconnected in Overlook/);
  await crash();
  await serve();
  await sleep(1500);
  assert.equal(O.asked.length, from, 'nor after a restart');
  assert.equal(O.answerTo(it), null);
  O.queue = [];
});

test('unlinked, nothing more is sent or obeyed, with Overlook away or there', t.opts, async () => {
  const link = async () => {
    O.request = null;
    const at = terminal('link', pat.id, '--to', O.url);
    await at.sees(/BKTR-WQZM/);
    O.approve();
    await at.sees(/\[y\/N\]/);
    at.type('y');
    await at.sees(/ended 0/);
    assert.equal((await said(O.send('ping'))).outcome, 'done');
  };
  await link();
  assert.match((await cli(['unlink'])).text, /Unlinked/);
  assert.equal(O.token, null, 'and Overlook was told');
  assert.equal(fs.existsSync(path.join(dir, 'machine.json')), false);
  await link();
  const port = O.server.address().port;
  await new Promise((r) => { O.server.closeAllConnections(); O.server.close(r); });
  const r = await cli(['unlink']);
  assert.equal(r.code, 0);
  assert.match(r.text, /could not be told/);
  assert.equal(fs.existsSync(path.join(dir, 'machine.json')), false);
  await new Promise((x) => O.server.listen(port, '127.0.0.1', x));
  const from = O.asked.length;
  await sleep(1500);
  assert.equal(O.asked.length, from);
  assert.ok((await owner('GET', '/sessions')).sessions.some((s) => s.id === t.id));
});

test('all it said of itself was in the shape Overlook reads', t.opts, () => {
  const schema = JSON.parse(fs.readFileSync(path.join(REPO, 'test', 'fixtures', 'machine-state.schema.json'), 'utf8'));
  assert.ok(O.states.length > 20 && O.states.some((s) => s.turns?.length) && O.states.some((s) => s.panels));
  for (const s of O.states) assert.deepEqual(misfits(schema, s), []);
});
