import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fakeSlack } from '../fakes/slack.js';

/*
 * The director's hands end to end: a real tracker, its API called as the
 * director calls it, Slack stood in for by a fake, and Claude Code by the fake
 * terminal UI in real tmux panes on a private tmux server.
 */
const REPO = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const CLI = path.join(REPO, 'bin', 'cli.js');
const FAKE = path.join(REPO, 'fakes', 'claude.js');
const hasTmux = spawnSync('tmux', ['-V']).status === 0;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-director-'));
const sock = path.join(root, 'tmux.sock');
const env0 = { ...process.env };
for (const k of ['TMUX', 'TMUX_PANE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_TRACKER_EXTRA_DIRS']) delete env0[k];
const tmux = (...args) => spawnSync('tmux', ['-S', sock, ...args], { encoding: 'utf8', env: env0 });
process.on('exit', () => { tmux('kill-server'); fs.rmSync(root, { recursive: true, force: true }); });
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => process.exit(1));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 20_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err; }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

const PORT = 47941;
const home = path.join(root, 'box');
const data = path.join(home, 'data');
const prof = path.join(home, '.claude');
for (const d of [path.join(prof, 'projects'), path.join(prof, 'sessions'), data]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(prof, 'settings.json'), '{}');
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'box-acct', emailAddress: 'box@example.com' } }));
// What the director starts: the fake, with a new session id each time, in the folder it was started in.
// ps, failing while this file is there: as a ps that times out on a loaded box.
const psFails = path.join(home, 'ps-fails');
const shims = path.join(root, 'shims');
fs.mkdirSync(shims, { recursive: true });
fs.writeFileSync(path.join(shims, 'ps'), `#!/bin/sh\n[ -e '${psFails}' ] && exit 2\nexec '${spawnSync('sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).stdout.trim()}' "$@"\n`, { mode: 0o755 });
// Named claude, as tmux sees Claude Code, in the profile CLAUDE_CONFIG_DIR names, or the default one.
fs.mkdirSync(path.join(root, 'bin'));
fs.symlinkSync(process.execPath, path.join(root, 'bin', 'claude'));
const LAUNCH = `'${path.join(root, 'bin', 'claude')}' '${FAKE}' "\${CLAUDE_CONFIG_DIR:-${prof}}" "$('${process.execPath}' -p 'crypto.randomUUID()')" "$PWD"`;

let slack, proc, log = '';
const t = {};
const env = () => ({
  ...env0, PATH: `${shims}:${env0.PATH}`, HOME: home, CLAUDE_TRACKER_DIR: data, CLAUDE_TRACKER_NOTIFY: '0', NO_COLOR: '1',
  CLAUDE_TRACKER_SLACK_API: slack.api, CLAUDE_TRACKER_PANES_MS: '250', CLAUDE_TRACKER_LAUNCH: LAUNCH,
  CLAUDE_TRACKER_DIRECTOR_IDLE: '0.05', CLAUDE_TRACKER_DIRECTOR_LAUNCH_S: '8,20',
  BOX_GPU_DIR: path.join(home, 'box-gpu'), BOX_HEAVY_DIR: path.join(home, 'box-heavy'), BOX_GPU_STATE: path.join(home, 'gpu-state'),
});
function start() {
  log = '';
  proc = spawn(process.execPath, [CLI, 'serve', '--no-tui', '--port', String(PORT)], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (b) => { log += b; });
  proc.stderr.on('data', (b) => { log += b; });
}
const stopTracker = () => new Promise((r) => { if (proc?.exitCode !== null) return r(); proc.once('exit', r); proc.kill(); });

const key = () => fs.readFileSync(path.join(data, 'director.key'), 'utf8').trim();
async function api(method, p, body, headers = {}) {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/director${p}`, {
    method, headers: { authorization: `Bearer ${key()}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const ok = async (method, p, body) => {
  const r = await api(method, p, body);
  assert.equal(r.status, 200, `${method} ${p}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const events = async () => (await ok('GET', '/events?after=0')).events;
const event = (what, pred) => until(what, async () => (await events()).find(pred));

const transcriptOf = (cwd, id, profile = prof) => path.join(profile, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`);
const said = (file) => { try { return fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
const prompts = (file) => said(file).filter((e) => e.type === 'user' && e.origin?.kind === 'human').map((e) => e.message.content);
const replies = (file) => said(file).filter((e) => e.type === 'assistant').flatMap((e) => e.message.content.filter((b) => b.type === 'text').map((b) => b.text));
const inThread = (ts) => slack.posts().filter((p) => p.thread_ts === ts);
const blocksText = (m) => JSON.stringify(m?.blocks ?? []);
const threadTs = (link) => link.match(/\/p(\d+)$/)[1].replace(/(\d{6})$/, '.$1');

test.before(async () => { slack = await fakeSlack(); });
test.after(async () => {
  await stopTracker();
  tmux('kill-server');
  slack?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('the key is made on first start, and nothing gets in without it or from a web page', { skip: !hasTmux && 'needs tmux', timeout: 60_000 }, async () => {
  fs.writeFileSync(path.join(data, 'slack.json'), JSON.stringify({ botToken: 'xoxb-test', appToken: 'xapp-test', team: 'T1', url: 'https://test.slack.com/', owner: 'U1', channel: 'C1' }), { mode: 0o600 });
  // The owner's own session, started by hand: the director may read it, not write to it.
  t.alphaCwd = path.join(home, 'work', 'alpha');
  fs.mkdirSync(t.alphaCwd, { recursive: true });
  t.alpha = 'aaaaaaaa-1111-2222-3333-444444444444';
  tmux('new-session', '-d', '-s', 'alpha', '-x', '120', '-y', '40', '-c', t.alphaCwd, 'sh');
  tmux('send-keys', '-t', 'alpha', '-l', `PS1='$ ' exec 2>/dev/null; '${process.execPath}' '${FAKE}' '${prof}' ${t.alpha} '${t.alphaCwd}'`);
  tmux('send-keys', '-t', 'alpha', 'Enter');
  await until('the fake Claude to register', () => fs.readdirSync(path.join(prof, 'sessions')).length);
  start();
  await until('the tracker', async () => (await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok);
  assert.match(key(), /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(path.join(data, 'director.key')).mode & 0o777, 0o600);
  const none = await fetch(`http://127.0.0.1:${PORT}/api/director/sessions`);
  assert.equal(none.status, 401);
  assert.equal((await api('GET', '/sessions', null, { authorization: 'Bearer nope' })).status, 401);
  assert.equal((await api('GET', '/sessions', null, { origin: `http://127.0.0.1:${PORT}` })).status, 403, 'a page on the dashboard itself is refused too');
  const list = await until('alpha listed, with its thread', async () => {
    const r = await ok('GET', '/sessions');
    return r.sessions.find((s) => s.id === t.alpha && s.thread) && r;
  });
  assert.equal(list.paused, false);
  const a = list.sessions.find((s) => s.id === t.alpha);
  assert.equal(a.owner, 'owner');
  assert.equal(a.state, 'idle');
  assert.equal(a.tmux, 'alpha');
  assert.equal(a.cwd, t.alphaCwd);
  assert.equal(a.home, t.alphaCwd, 'home is the folder it was started in');
  // It cds into a repository inside its folder: where it is moves, where it was started stays.
  const sub = path.join(t.alphaCwd, 'oc-packages');
  fs.mkdirSync(sub, { recursive: true });
  const alphaT = transcriptOf(t.alphaCwd, t.alpha);
  fs.mkdirSync(path.dirname(alphaT), { recursive: true });
  const cdTo = (cwd) => fs.appendFileSync(alphaT, JSON.stringify({ type: 'system', subtype: 'informational', content: 'cd', cwd, sessionId: t.alpha, timestamp: new Date().toISOString() }) + '\n');
  cdTo(sub);
  const moved = await until('its folder moved', async () => (await ok('GET', '/sessions')).sessions.find((s) => s.id === t.alpha && s.cwd === sub));
  assert.equal(moved.home, t.alphaCwd, 'home stays where it was started');
  cdTo(t.alphaCwd);
  await until('back where it started', async () => (await ok('GET', '/sessions')).sessions.find((s) => s.id === t.alpha && s.cwd === t.alphaCwd));
  assert.match(a.thread, /^https:\/\/test\.slack\.com\/archives\/C1\/p\d+$/);
  t.alphaThread = threadTs(a.thread);
  const w = await api('POST', `/sessions/${t.alpha}/type`, { text: 'not yours' });
  assert.equal(w.status, 403);
  assert.match(w.body.error, /not the director's session/);
  assert.equal((await api('POST', '/sessions/nope/type', { text: 'x' })).status, 404);
});

test('it starts a session of its own, types its first message, and hears the turn end', { skip: !hasTmux, timeout: 60_000 }, async () => {
  t.cwd = path.join(home, 'work', 'beta');
  fs.mkdirSync(t.cwd, { recursive: true });
  const r = await ok('POST', '/sessions', { cwd: t.cwd, prompt: 'hello from the director', name: 'beta-dir' });
  assert.equal(r.tmux, 'beta-dir');
  assert.match(r.id, /^[0-9a-f-]{36}$/);
  t.id = r.id;
  t.transcript = transcriptOf(t.cwd, t.id);
  const started = await event('started', (e) => e.kind === 'started' && e.session === t.id);
  assert.deepEqual({ cwd: started.detail.cwd, owner: started.detail.owner }, { cwd: t.cwd, owner: 'director' });
  await until('its first message typed', () => prompts(t.transcript).includes('hello from the director'));
  const done = await event('turn_done', (e) => e.kind === 'turn_done' && e.session === t.id);
  assert.deepEqual(done.detail, { n: 1, answerPreview: 'echo: hello from the director' });
  const s = (await ok('GET', `/sessions/${t.id}`));
  assert.equal(s.owner, 'director');
  t.thread = threadTs(s.thread);
  // Its thread shows what the director did, as the director's.
  const shown = inThread(t.thread).map(blocksText).join('\n');
  assert.match(shown, /the director\* started this session/);
  assert.match(shown, /the director\* typed:.*hello from the director/);
  const turn = await until('the turn in the thread', () => inThread(t.thread).find((p) => /echo: hello from the director/.test(p.text)));
  assert.match(blocksText(turn), /asked via the director/);
  assert.ok(!/at the terminal/.test(blocksText(turn)));
  const turns = await ok('GET', `/sessions/${t.id}/turns?after=0`);
  assert.equal(turns.next, 1);
  assert.equal(turns.turns.length, 1);
  assert.deepEqual({ ...turns.turns[0], at: null }, { n: 1, at: null, prompt: 'hello from the director', answer: 'echo: hello from the director', tools: [{ verb: 'ran', what: 'echo hi' }], done: true });
  assert.deepEqual((await ok('GET', `/sessions/${t.id}/turns?after=1`)).turns, []);
});

test('a prompt is an event with its choices; a message for it is held; a choice answers it, by name', { skip: !hasTmux, timeout: 60_000 }, async () => {
  assert.deepEqual(await ok('POST', `/sessions/${t.id}/type`, { text: 'ASK to run ls' }), { sent: true, queued: false });
  const w = await event('waiting', (e) => e.kind === 'waiting' && e.session === t.id);
  assert.equal(w.detail.title, 'Do you want to proceed?');
  assert.deepEqual(w.detail.choices, [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }]);
  const listed = (await ok('GET', `/sessions/${t.id}`));
  assert.equal(listed.state, 'waiting');
  assert.equal(listed.waiting.title, 'Do you want to proceed?');
  const scr = await ok('GET', `/sessions/${t.id}/screen`);
  assert.match(scr.text, /1\. Yes/);
  // A message while it asks goes in only after the answer: never as one.
  assert.deepEqual(await ok('POST', `/sessions/${t.id}/type`, { text: 'after the prompt' }), { held: true });
  const alert = await until('the alert', () => inThread(t.thread).find((p) => /needs you/.test(blocksText(p))));
  await ok('POST', `/sessions/${t.id}/keys`, { keys: ['2'] });
  await until('the session to be answered no', () => replies(t.transcript).includes('denied'));
  await until('the alert to say who chose what', () => /the director chose 2\. No$/.test(slack.messages.get(alert.ts)?.text ?? ''));
  assert.match(inThread(t.thread).map(blocksText).join('\n'), /the director\* chose \*2\. No\*/);
  await until('the held message to go in after', () => prompts(t.transcript).includes('after the prompt'));
  const p = prompts(t.transcript);
  assert.ok(p.indexOf('after the prompt') > p.indexOf('ASK to run ls'));
});

test('a message is sent when its box empties, however slowly Claude draws that, and only then', { skip: !hasTmux, timeout: 90_000 }, async () => {
  const folder = (name, start) => {
    const d = path.join(home, 'work', name);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, '.fake-start'), JSON.stringify(start));
    return d;
  };
  // As a Claude Code using 3 GB does: the message taken at once, its box still drawn full a while.
  const slowCwd = folder('slow-draw', { redraw: 1500 });
  const deafCwd = folder('deaf-enter', { enter: 'ignore' });
  const [slow, deaf] = await Promise.all([
    ok('POST', '/sessions', { cwd: slowCwd, name: 'slow-draw' }),
    ok('POST', '/sessions', { cwd: deafCwd, name: 'deaf-enter' }),
  ]);
  try {
    assert.deepEqual(await ok('POST', `/sessions/${slow.id}/type`, { text: 'drawn late' }), { sent: true, queued: false });
    assert.ok(prompts(transcriptOf(slowCwd, slow.id)).includes('drawn late'));
    // Enter that does nothing leaves it in the box: not sent, and said so.
    assert.deepEqual(await ok('POST', `/sessions/${deaf.id}/type`, { text: 'never sent' }), { sent: false, queued: false });
    assert.ok(!prompts(transcriptOf(deafCwd, deaf.id)).includes('never sent'));
  } finally {
    for (const n of ['slow-draw', 'deaf-enter']) tmux('kill-session', '-t', `=${n}`);
  }
});

test('keys by name, a slash command, and the Ctrl-C it never sends', { skip: !hasTmux, timeout: 60_000 }, async () => {
  await until('idle again', async () => (await ok('GET', `/sessions/${t.id}`)).state === 'idle');
  const bad = await api('POST', `/sessions/${t.id}/keys`, { keys: ['ctrl-c'] });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /Ctrl-C/);
  assert.equal((await api('POST', `/sessions/${t.id}/command`, { name: 'rm' })).status, 400);
  await ok('POST', `/sessions/${t.id}/command`, { name: 'compact' });
  await until('/compact run', () => said(t.transcript).some((e) => e.type === 'user' && /<command-name>\/compact</.test(e.message?.content ?? '')));
  assert.match(inThread(t.thread).map(blocksText).join('\n'), /the director\* ran `\/compact`/);
  const r = await ok('POST', `/sessions/${t.id}/keys`, { keys: ['shift-tab'] });
  assert.match(r.screen, /accept edits on/);
  assert.equal(tmux('display', '-p', '-t', 'beta-dir', '#{pane_current_command}').stdout.trim(), 'claude', 'still running: no Ctrl-C');
});

test('a session that cannot be read for a moment has not ended, and is still the director\'s', { skip: !hasTmux, timeout: 60_000 }, async () => {
  const before = (await events()).at(-1).seq;
  // Its registry entry caught mid-rewrite, for a few looks.
  const dir = path.join(prof, 'sessions');
  const file = fs.readdirSync(dir).map((n) => path.join(dir, n)).find((f) => f.endsWith('.json') && fs.readFileSync(f, 'utf8').includes(t.id));
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '');
  await sleep(1500);
  fs.writeFileSync(`${file}.tmp`, text);
  fs.renameSync(`${file}.tmp`, file);
  // ps failing, for a few looks.
  fs.writeFileSync(psFails, '');
  await sleep(1500);
  fs.unlinkSync(psFails);
  await sleep(1000);
  const since = (await ok('GET', `/events?after=${before}`)).events.filter((e) => e.session === t.id);
  assert.deepEqual(since.filter((e) => e.kind === 'exited' || e.kind === 'started'), [], 'it never left');
  assert.equal((await ok('GET', `/sessions/${t.id}`)).owner, 'director');
});

test('context nearly full is said at 70%, and again at 85%', { skip: !hasTmux, timeout: 90_000 }, async () => {
  await ok('POST', `/sessions/${t.id}/type`, { text: 'CONTEXT 700000' });
  const first = await event('context_high at 70%', (e) => e.kind === 'context_high' && e.session === t.id, 45_000);
  assert.deepEqual(first.detail, { percent: 72 });
  assert.deepEqual((await ok('GET', `/sessions/${t.id}`)).context, { tokens: 700000, percent: 72 });
  await ok('POST', `/sessions/${t.id}/type`, { text: 'CONTEXT 720000' });
  await until('that turn', async () => (await ok('GET', `/sessions/${t.id}`)).context?.tokens === 720000, 45_000);
  await ok('POST', `/sessions/${t.id}/type`, { text: 'CONTEXT 840000' });
  await event('context_high at 85%', (e) => e.kind === 'context_high' && e.session === t.id && e.detail.percent === 87, 45_000);
  assert.equal((await events()).filter((e) => e.kind === 'context_high' && e.session === t.id).length, 2, 'once per level');
});

test('a turn that stops on the plan\'s limit says so, and when the limit resets', { skip: !hasTmux, timeout: 60_000 }, async () => {
  await until('idle', async () => (await ok('GET', `/sessions/${t.id}`)).state === 'idle');
  await ok('POST', `/sessions/${t.id}/type`, { text: 'LIMIT then' });
  const done = await event('the turn on the limit', (e) => e.kind === 'turn_done' && e.session === t.id && e.detail.answerPreview.includes('hit your limit'));
  const limit = { kind: 'rate_limit', resetsAt: 1795111200000 };
  assert.deepEqual(done.detail.error, limit);
  const [turn] = (await ok('GET', `/sessions/${t.id}/turns?after=${done.detail.n - 1}&limit=1`)).turns;
  assert.equal(turn.n, done.detail.n);
  assert.deepEqual(turn.error, limit);
  // A turn that answers says nothing of one.
  await ok('POST', `/sessions/${t.id}/type`, { text: 'after the limit' });
  const next = await event('the next turn', (e) => e.kind === 'turn_done' && e.session === t.id && e.detail.n === done.detail.n + 1);
  assert.equal(next.detail.error, undefined);
  assert.equal((await ok('GET', `/sessions/${t.id}/turns?after=${done.detail.n}`)).turns[0].error, undefined);
});

test('`director pause` in the channel refuses every write until `director resume`, which an app cannot send', { skip: !hasTmux, timeout: 60_000 }, async () => {
  slack.message({ channel: 'C1', user: 'U1', text: 'director pause' });
  await event('paused', (e) => e.kind === 'paused');
  assert.equal((await ok('GET', '/sessions')).paused, true);
  const w = await api('POST', `/sessions/${t.id}/type`, { text: 'while paused' });
  assert.equal(w.status, 409);
  assert.equal((await api('POST', '/sessions', { cwd: t.cwd })).status, 409);
  const footer = { type: 'context', block_id: 'mcp_attribution_footer', elements: [{ type: 'mrkdwn', text: '*Sent using* Claude' }] };
  slack.message({ channel: 'C1', user: 'U1', app_id: 'A08SF47R6P4', text: 'director resume *Sent using* Claude', blocks: [
    { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'director resume' }] }] }, footer] });
  await until('the refusal', () => slack.posts('C1').find((p) => /Resume the director yourself/.test(p.text ?? '')));
  assert.equal((await ok('GET', '/sessions')).paused, true);
  slack.message({ channel: 'C1', user: 'U1', text: 'director resume' });
  await event('resumed', (e) => e.kind === 'resumed');
  assert.equal((await ok('GET', '/sessions')).paused, false);
  assert.ok(!prompts(t.transcript).includes('while paused'));
});

test('`;director` hands the owner\'s session over and `;mine` takes it back; an app\'s post cannot hand one over', { skip: !hasTmux, timeout: 60_000 }, async () => {
  const footer = { type: 'context', block_id: 'mcp_attribution_footer', elements: [{ type: 'mrkdwn', text: '*Sent using* Claude' }] };
  slack.message({ channel: 'C1', user: 'U1', app_id: 'A08SF47R6P4', thread_ts: t.alphaThread, text: ';director *Sent using* Claude', blocks: [
    { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: ';director' }] }] }, footer] });
  await until('the refusal', () => inThread(t.alphaThread).find((p) => /hand a session over yourself/.test(p.text ?? '')));
  assert.equal((await ok('GET', `/sessions/${t.alpha}`)).owner, 'owner');
  slack.message({ channel: 'C1', user: 'U1', thread_ts: t.alphaThread, text: ';director' });
  await event('handed_over', (e) => e.kind === 'handed_over' && e.session === t.alpha);
  assert.equal((await ok('GET', `/sessions/${t.alpha}`)).owner, 'director');
  await until('the card to say so', () => /the director's/.test(blocksText(slack.messages.get(t.alphaThread))));
  await ok('POST', `/sessions/${t.alpha}/type`, { text: 'typed by the director' });
  await until('it typed', () => prompts(transcriptOf(t.alphaCwd, t.alpha)).includes('typed by the director'));
  slack.message({ channel: 'C1', user: 'U1', thread_ts: t.alphaThread, text: ';mine' });
  await event('taken_back', (e) => e.kind === 'taken_back' && e.session === t.alpha);
  assert.equal((await api('POST', `/sessions/${t.alpha}/type`, { text: 'not any more' })).status, 403);
});

test('the Director thread: a decision with buttons, a tap, a reply, and an edit', { skip: !hasTmux, timeout: 60_000 }, async () => {
  const choices = [{ key: 'ship', label: 'Ship it' }, { key: 'wait', label: 'Not now' }];
  const { ts } = await ok('POST', '/thread', { text: 'Ship *the app* v2?', kind: 'decision', ref: 'dec-1', choices });
  const posted = slack.messages.get(ts);
  const top = slack.messages.get(posted.thread_ts);
  assert.equal(top.text, 'Director');
  assert.match(posted.text, /^<@U1> /, 'a decision mentions the owner');
  const buttons = posted.blocks.find((b) => b.type === 'actions').elements;
  assert.deepEqual(buttons.map((b) => b.text.text), ['Ship it', 'Not now']);
  // Someone else's tap is nobody's.
  slack.push('interactive', { type: 'block_actions', user: { id: 'U2' }, channel: { id: 'C1' }, message: { ts, thread_ts: posted.thread_ts }, actions: [{ action_id: buttons[0].action_id, value: buttons[0].value }] });
  slack.push('interactive', { type: 'block_actions', user: { id: 'U1' }, channel: { id: 'C1' }, message: { ts, thread_ts: posted.thread_ts }, actions: [{ action_id: buttons[1].action_id, value: buttons[1].value }] });
  const chose = await event('owner_choice', (e) => e.kind === 'owner_choice');
  assert.deepEqual(chose.detail, { ref: 'dec-1', choice: 'wait' });
  assert.equal((await events()).filter((e) => e.kind === 'owner_choice').length, 1);
  await until('its buttons gone', () => !slack.messages.get(ts).blocks.some((b) => b.type === 'actions') && /you chose \*Not now\*/.test(blocksText(slack.messages.get(ts))));
  await ok('POST', `/thread/${ts}`, { text: 'Ship *the app* v2? · answered: Not now' });
  assert.match(blocksText(slack.messages.get(ts)), /answered: Not now/);
  assert.equal((await api('POST', `/thread/${t.alphaThread}`, { text: 'not its message' })).status, 404);
  // A reply is a message for it; `;1` answers its newest open question.
  slack.message({ channel: 'C1', user: 'U1', thread_ts: posted.thread_ts, text: 'what about the docs?' });
  const msg = await event('owner_message', (e) => e.kind === 'owner_message');
  assert.deepEqual(msg.detail, { text: 'what about the docs?' });
  const q2 = await ok('POST', '/thread', { text: 'Docs first?', kind: 'decision', ref: 'dec-2', choices });
  slack.message({ channel: 'C1', user: 'U1', thread_ts: posted.thread_ts, text: ';1' });
  const chose2 = await event('the second choice', (e) => e.kind === 'owner_choice' && e.detail.ref === 'dec-2');
  assert.deepEqual(chose2.detail, { ref: 'dec-2', choice: 'ship' });
  await until('its buttons gone too', () => !slack.messages.get(q2.ts).blocks.some((b) => b.type === 'actions'));
  const brief = await ok('POST', '/thread', { text: 'Today: two tasks.', kind: 'brief' });
  assert.equal(slack.messages.get(brief.ts).thread_ts, posted.thread_ts, 'one Director thread');
});

test('events: a long poll that wakes on the next one, idle, and seq that survives a restart', { skip: !hasTmux, timeout: 90_000 }, async () => {
  const idle = await event('idle', (e) => e.kind === 'idle' && e.session === t.id);
  assert.deepEqual(idle.detail, { minutes: 0.05 });
  // Once nothing else is coming: a poll that finds nothing for a second.
  let next = (await ok('GET', '/events?after=0')).next;
  await until('a quiet moment', async () => {
    const r = await ok('GET', `/events?after=${next}&wait=1`);
    next = r.next;
    return !r.events.length;
  });
  const t0 = Date.now();
  const waiting = ok('GET', `/events?after=${next}&wait=20`);
  await sleep(500);
  slack.message({ channel: 'C1', user: 'U1', text: 'director are you there?' });
  const got = await waiting;
  assert.ok(Date.now() - t0 < 10_000, 'woke when it came, not at the end of the wait');
  assert.deepEqual(got.events.map((e) => [e.kind, e.detail]), [['owner_message', { text: 'are you there?' }]]);
  assert.equal(got.next, got.events[0].seq);
  // Taken by the director: the message says so.
  await until('the reply marked read', () => slack.reactions(slack.sent.at(-1)).includes('eyes'));
  const quiet = await ok('GET', `/events?after=${got.next}&wait=1`);
  assert.deepEqual(quiet, { events: [], next: got.next });
  await stopTracker();
  start();
  await until('the tracker back', async () => (await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok);
  const kept = await ok('GET', `/events?after=${got.next - 1}`);
  assert.equal(kept.events[0].seq, got.next);
  // What it owns survives too.
  assert.equal((await until('beta listed again', async () => (await ok('GET', '/sessions')).sessions.find((s) => s.id === t.id))).owner, 'director');
  slack.message({ channel: 'C1', user: 'U1', text: 'director after the restart' });
  const after = await event('a new event', (e) => e.kind === 'owner_message' && e.detail.text === 'after the restart');
  assert.ok(after.seq > got.next);
});

test('stop ends it with /exit, and it is gone', { skip: !hasTmux, timeout: 60_000 }, async () => {
  await ok('POST', `/sessions/${t.id}/stop`);
  const exited = await event('exited', (e) => e.kind === 'exited' && e.session === t.id);
  assert.equal(exited.detail, null, 'stopped, so nothing to keep of its screen');
  // One it started goes with its tmux session; the owner's keep theirs.
  await until('its tmux session closed', () => tmux('has-session', '-t', '=beta-dir').status !== 0);
  assert.equal(tmux('has-session', '-t', '=alpha').status, 0);
  assert.match(inThread(t.thread).map(blocksText).join('\n'), /the director\* stopped it with `\/exit`/);
  assert.equal((await api('POST', `/sessions/${t.id}/type`, { text: 'x' })).status, 404);
  assert.ok(!/director/.test(log.replace(/director\.key/g, '')), `nothing went wrong: ${log}`);
});

test('on an account of its own: refused until its token and profile are ready, told how to answer what Claude asks there, and the token reaches Claude alone', { skip: !hasTmux, timeout: 60_000 }, async () => {
  const envFile = path.join(home, 'bot.env');
  const profile = path.join(home, '.claude-bot');
  fs.writeFileSync(path.join(data, 'director.json'), JSON.stringify({ accounts: { bot: { env: envFile, profile } } }));
  const cwd = path.join(home, 'work', 'gamma');
  fs.mkdirSync(cwd, { recursive: true });
  const refused = async (body, status, why) => {
    const r = await api('POST', '/sessions', { cwd, ...body });
    assert.equal(r.status, status, JSON.stringify(r.body));
    assert.match(r.body.error, why);
  };
  await refused({}, 400, /say which - bot/);
  await refused({ account: 'owner' }, 400, /one of bot/);
  await refused({ account: 'bot' }, 409, /no token yet/);
  fs.writeFileSync(envFile, 'DATABASE_URL=postgres://secret\nexport CLAUDE_CODE_OAUTH_TOKEN="sk-ant-oat01-TEST_token-123"\n', { mode: 0o600 });
  await refused({ account: 'bot' }, 409, /not set up yet/);
  fs.mkdirSync(profile, { recursive: true });
  // Set up, and nothing trusted in it: whether a folder is, is Claude's to say as it starts.
  fs.writeFileSync(path.join(profile, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: {} }));
  const untrusted = path.join(home, 'work', 'gamma-new');
  fs.mkdirSync(untrusted, { recursive: true });
  fs.writeFileSync(path.join(untrusted, '.fake-start'), JSON.stringify({ then: 'ask' }));
  const asked = await api('POST', '/sessions', { cwd: untrusted, account: 'bot', name: 'gamma-new' });
  assert.equal(asked.status, 409, JSON.stringify(asked.body));
  assert.match(asked.body.error, /^Claude asked something before it started, so it was closed: Accessing workspace:.*trust.* - answer it once in ~\/\.claude-bot: run `CLAUDE_CONFIG_DIR=~\/\.claude-bot claude` in that folder, or in the git repo it is a worktree of/);
  await until('the start that asked closed', () => tmux('has-session', '-t', '=gamma-new').status !== 0);
  // Named through a symlink, it is the folder all the same.
  fs.symlinkSync(path.join(home, 'work'), path.join(home, 'linked'));
  const r = await ok('POST', '/sessions', { cwd: path.join(home, 'linked', 'gamma'), account: 'bot', name: 'gamma-bot', prompt: 'hello from its own account' });
  // Its profile has never been used for more than a theme and a trusted folder: no projects/ yet, as Claude Code leaves it.
  assert.equal(r.pending, undefined, `it came up, in a profile with nothing in it yet: ${JSON.stringify(r)}`);
  const got = await until('what the session got', () => { try { return JSON.parse(fs.readFileSync(path.join(profile, `env-${r.id}.json`), 'utf8')); } catch { return null; } });
  assert.deepEqual(got, { token: 'sk-ant-oat01-TEST_token-123', configDir: profile });
  assert.deepEqual(fs.readdirSync(path.join(data, 'launch-env')), [], 'the file it came in is gone');
  await until('its first message', () => [cwd, path.join(home, 'linked', 'gamma')].some((c) => prompts(transcriptOf(c, r.id, profile)).includes('hello from its own account')));
  // Its transcript, in a projects/ that only now exists, is read like any other.
  const done = await event('its turn done', (e) => e.kind === 'turn_done' && e.session === r.id);
  assert.equal(done.detail.n, 1);
  const shown = tmux('capture-pane', '-p', '-S', '-2000', '-t', '=gamma-bot').stdout;
  assert.ok(!shown.includes('TEST_token') && !shown.includes('postgres'), 'nothing from the env file is ever shown');
  await ok('POST', `/sessions/${r.id}/stop`);
  await until('its tmux session closed', () => tmux('has-session', '-t', '=gamma-bot').status !== 0);
});

test('a start that will not come up is given up, its pane closed, saying why', { skip: !hasTmux, timeout: 90_000 }, async () => {
  fs.rmSync(path.join(data, 'director.json'));
  const folder = (name, start) => {
    const d = path.join(home, 'work', name);
    fs.mkdirSync(d, { recursive: true });
    if (start) fs.writeFileSync(path.join(d, '.fake-start'), JSON.stringify(start));
    return d;
  };
  const gone = (name) => until(`${name} closed`, () => tmux('has-session', '-t', `=${name}`).status !== 0);
  const [died, asked, askedLate, hung, slow] = await Promise.all([
    api('POST', '/sessions', { cwd: folder('delta', { then: 'die' }), name: 'delta-dir' }),
    api('POST', '/sessions', { cwd: folder('eps', { then: 'ask' }), name: 'eps-dir' }),
    api('POST', '/sessions', { cwd: folder('zeta', { after: 10_000, then: 'ask' }), name: 'zeta-dir' }),
    api('POST', '/sessions', { cwd: folder('eta', { then: 'hang' }), name: 'eta-dir' }),
    api('POST', '/sessions', { cwd: folder('theta', { after: 10_000 }), name: 'theta-dir', prompt: 'hello, late' }),
  ]);
  // Ended, or asked, while its start waited: refused, saying so.
  assert.equal(died.status, 409, JSON.stringify(died.body));
  assert.match(died.body.error, /^Claude ended before it started: .*the fake could not start/);
  assert.equal(asked.status, 409, JSON.stringify(asked.body));
  assert.match(asked.body.error, /^Claude asked something before it started, so it was closed: Accessing workspace:.*trust/);
  assert.doesNotMatch(asked.body.error, /answer it once/, 'on the owner\'s own profile, nothing more to say');
  await gone('delta-dir');
  await gone('eps-dir');
  // Not up yet: pending, then given up once it asks, or once it has taken far too long.
  for (const r of [askedLate, hung, slow]) {
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.id, null);
    assert.match(r.body.pending, /launch_failed/);
  }
  const failed = (tmuxName) => event(`launch_failed for ${tmuxName}`, (e) => e.kind === 'launch_failed' && e.detail.tmux === tmuxName, 40_000);
  const late = await failed('zeta-dir');
  assert.equal(late.session, null);
  assert.equal(late.detail.cwd, path.join(home, 'work', 'zeta'));
  assert.match(late.detail.why, /^Claude asked something before it started, so it was closed: Accessing workspace:/);
  await gone('zeta-dir');
  assert.match((await failed('eta-dir')).detail.why, /^Claude was not up after 20 seconds, so it was closed$/);
  await gone('eta-dir');
  // One that is only slow comes up the director's, with its first message, said by its started event.
  const up = await event('theta started', (e) => e.kind === 'started' && e.detail.tmux === 'theta-dir', 40_000);
  assert.equal(up.detail.owner, 'director');
  await until('its first message', () => prompts(transcriptOf(path.join(home, 'work', 'theta'), up.session)).includes('hello, late'));
  assert.equal((await ok('GET', `/sessions/${up.session}`)).owner, 'director');
  assert.ok(!(await events()).some((e) => e.kind === 'launch_failed' && e.detail.tmux === 'theta-dir'));
  await ok('POST', `/sessions/${up.session}/stop`);
  await gone('theta-dir');
});

test('one it started that ends on its own goes with its tmux session, its last lines kept, unless someone has it open', { skip: !hasTmux, timeout: 60_000 }, async () => {
  const cwd = path.join(home, 'work', 'iota');
  fs.mkdirSync(cwd, { recursive: true });
  const crash = async (name) => {
    const { id } = await ok('POST', '/sessions', { cwd, name });
    const thread = threadTs(await until('its thread', async () => (await ok('GET', `/sessions/${id}`)).thread));
    return { id, thread, crash: () => ok('POST', `/sessions/${id}/type`, { text: 'CRASH now' }) };
  };
  const note = (thread) => until('the note in its thread', () => inThread(thread).map(blocksText).find((b) => /ended without \*the director\* stopping it/.test(b)));
  const a = await crash('iota-dir');
  await a.crash();
  const ex = await event('exited', (e) => e.kind === 'exited' && e.session === a.id);
  assert.match(ex.detail.screen, /Error: the fake crashed/);
  await until('its tmux session closed', () => tmux('has-session', '-t', '=iota-dir').status !== 0);
  const said = await note(a.thread);
  assert.match(said, /so its tmux session was closed\. Its last lines:/);
  assert.match(said, /the fake crashed/);
  // Someone has it open: left as it is.
  const b = await crash('kappa-dir');
  // A terminal attached to it, kept open by its input staying open.
  const viewer = spawn('script', ['-qfc', `tmux -S '${sock}' attach -t =kappa-dir`, '/dev/null'], { env: { ...env0, TERM: 'xterm' }, stdio: ['pipe', 'ignore', 'ignore'] });
  try {
    await until('someone looking', () => tmux('list-sessions', '-F', '#{session_name} #{session_attached}').stdout.includes('kappa-dir 1'));
    await b.crash();
    const ex2 = await event('exited', (e) => e.kind === 'exited' && e.session === b.id);
    assert.match(ex2.detail.screen, /Error: the fake crashed/);
    const said2 = await note(b.thread);
    assert.ok(!/so its tmux session was closed/.test(said2), said2);
    assert.equal(tmux('has-session', '-t', '=kappa-dir').status, 0, 'left open while someone looks');
  } finally {
    viewer.kill();
    tmux('kill-session', '-t', '=kappa-dir');
  }
});

/* --- the owner's key, for Overlook ------------------------------------------------ */

const ownerKey = () => fs.readFileSync(path.join(data, 'owner.key'), 'utf8').trim();
const asOwner = (method, p, body) => api(method, p, body, { authorization: `Bearer ${ownerKey()}` });
const okOwner = async (method, p, body) => {
  const r = await asOwner(method, p, body);
  assert.equal(r.status, 200, `owner ${method} ${p}: ${JSON.stringify(r.body)}`);
  return r.body;
};

test('the owner\'s key types into and answers any session, shown in its thread as the owner\'s, and a pause never holds it', { skip: !hasTmux, timeout: 60_000 }, async () => {
  assert.match(ownerKey(), /^[0-9a-f]{64}$/);
  assert.notEqual(ownerKey(), key());
  assert.equal(fs.statSync(path.join(data, 'owner.key')).mode & 0o777, 0o600);
  assert.equal((await asOwner('GET', '/sessions', null)).status, 200);
  assert.equal((await api('GET', '/sessions', null, { authorization: `Bearer ${ownerKey()}`, origin: 'https://overlook.technology' })).status, 403, 'never from a page');
  // The director's own lane stays its own.
  assert.equal((await asOwner('GET', '/events?after=0')).status, 403);
  assert.equal((await asOwner('POST', '/thread', { text: 'x', kind: 'note' })).status, 403);
  assert.equal((await ok('GET', `/sessions/${t.alpha}`)).owner, 'owner');
  slack.message({ channel: 'C1', user: 'U1', text: 'director pause' });
  await until('paused', async () => (await ok('GET', '/sessions')).paused);
  try {
    assert.equal((await api('POST', `/sessions/${t.alpha}/type`, { text: 'not the director' })).status, 409);
    const typed = await okOwner('POST', `/sessions/${t.alpha}/type`, { text: 'typed in Overlook' });
    assert.equal(typed.sent, true);
    const alphaT = transcriptOf(t.alphaCwd, t.alpha);
    await until('it typed', () => prompts(alphaT).includes('typed in Overlook'));
    assert.ok(!prompts(alphaT).includes('not the director'));
    await until('the thread to show it as the owner\'s', () => /you, in Overlook\* typed:/.test(inThread(t.alphaThread).map(blocksText).join('\n')));
    await until('idle', async () => (await okOwner('GET', `/sessions/${t.alpha}`)).state === 'idle');
    await okOwner('POST', `/sessions/${t.alpha}/type`, { text: 'ASK to run ls from Overlook' });
    await until('it asks', async () => (await okOwner('GET', `/sessions/${t.alpha}`)).state === 'waiting');
    await okOwner('POST', `/sessions/${t.alpha}/keys`, { choice: 1 });
    await until('approved', () => replies(alphaT).includes('approved'));
    await until('the choice in its thread', () => /you, in Overlook\* chose \*1\. Yes\*/.test(inThread(t.alphaThread).map(blocksText).join('\n')));
    await until('idle', async () => (await okOwner('GET', `/sessions/${t.alpha}`)).state === 'idle');
    await okOwner('POST', `/sessions/${t.alpha}/command`, { name: 'compact' });
    await until('/compact run', () => said(alphaT).some((e) => e.type === 'user' && /<command-name>\/compact</.test(e.message?.content ?? '')));
  } finally {
    // Resumed whatever happened, so a failure here is this test's alone.
    slack.message({ channel: 'C1', user: 'U1', text: 'director resume' });
    await until('resumed', async () => !(await ok('GET', '/sessions')).paused);
  }
});

test('the owner hands a session to the director from Overlook and takes it back; the director cannot', { skip: !hasTmux, timeout: 60_000 }, async () => {
  assert.equal((await api('POST', `/sessions/${t.alpha}/hand`, { to: 'director' })).status, 403);
  assert.equal((await asOwner('POST', `/sessions/${t.alpha}/hand`, { to: 'nobody' })).status, 400);
  assert.deepEqual(await okOwner('POST', `/sessions/${t.alpha}/hand`, { to: 'director' }), { owner: 'director', changed: true });
  assert.equal((await ok('GET', `/sessions/${t.alpha}`)).owner, 'director');
  await until('its thread to say so', () => /you, in Overlook\* handed this session to the director/.test(inThread(t.alphaThread).map(blocksText).join('\n')));
  await ok('POST', `/sessions/${t.alpha}/type`, { text: 'the director, handed it in Overlook' });
  await until('it typed', () => prompts(transcriptOf(t.alphaCwd, t.alpha)).includes('the director, handed it in Overlook'));
  assert.deepEqual(await okOwner('POST', `/sessions/${t.alpha}/hand`, { to: 'owner' }), { owner: 'owner', changed: true });
  assert.equal((await api('POST', `/sessions/${t.alpha}/type`, { text: 'not any more' })).status, 403);
  const kinds = (await events()).filter((e) => e.session === t.alpha).map((e) => e.kind);
  assert.deepEqual(kinds.filter((k) => k === 'handed_over' || k === 'taken_back').slice(-2), ['handed_over', 'taken_back']);
});

test('the owner starts a session as `new <folder>` does: the owner\'s, its first message typed, and a first question left to answer', { skip: !hasTmux, timeout: 90_000 }, async () => {
  const d = path.join(home, 'work', 'iota');
  fs.mkdirSync(d, { recursive: true });
  const r = await okOwner('POST', '/sessions', { cwd: d, name: 'iota-dir', prompt: 'hello from Overlook' });
  assert.ok(r.id, JSON.stringify(r));
  assert.equal(r.tmux, 'iota-dir');
  assert.equal((await ok('GET', `/sessions/${r.id}`)).owner, 'owner', 'the owner\'s, not the director\'s');
  await until('its first message', () => prompts(transcriptOf(d, r.id)).includes('hello from Overlook'));
  await until('idle', async () => (await okOwner('GET', `/sessions/${r.id}`)).state === 'idle');
  await okOwner('POST', `/sessions/${r.id}/stop`);
  await until('it ended', async () => (await asOwner('GET', `/sessions/${r.id}`)).status === 404);
  assert.equal(tmux('has-session', '-t', '=iota-dir').status, 0, 'the owner\'s tmux session stays, as one started by hand does');

  const k = path.join(home, 'work', 'kappa');
  fs.mkdirSync(k, { recursive: true });
  fs.writeFileSync(path.join(k, '.fake-start'), JSON.stringify({ then: 'ask' }));
  const a = await okOwner('POST', '/sessions', { cwd: k, name: 'kappa-dir' });
  assert.equal(a.id, null);
  assert.match(a.asks.text, /Is this a project you trust\?/);
  assert.deepEqual(a.asks.choices.map((c) => c.label), ['Yes, I trust this folder', 'No, exit']);
  const pane = encodeURIComponent(a.pane);
  assert.equal((await api('GET', `/launches/${pane}`)).status, 403, 'the owner\'s start is not the director\'s');
  assert.equal((await asOwner('GET', `/launches/${encodeURIComponent('%999')}`)).status, 404);
  assert.equal((await okOwner('GET', `/launches/${pane}`)).state, 'asking');
  // Up as the choice is answered - and then forgotten - or soon after.
  const chose = await okOwner('POST', `/launches/${pane}/keys`, { choice: 1 });
  const up = chose.state === 'up' ? chose : await until('kappa up', async () => { const x = await okOwner('GET', `/launches/${pane}`); return x.state === 'up' && x; });
  assert.equal((await ok('GET', `/sessions/${up.id}`)).owner, 'owner');
  await okOwner('POST', `/sessions/${up.id}/stop`);
  assert.equal((await asOwner('GET', `/launches/${pane}`)).status, 404, 'forgotten once up');

  // "No, exit": it ends before it starts, and its tmux session goes, so no shell is left unseen.
  const m = path.join(home, 'work', 'lambda');
  fs.mkdirSync(m, { recursive: true });
  fs.writeFileSync(path.join(m, '.fake-start'), JSON.stringify({ then: 'ask' }));
  const no = await okOwner('POST', '/sessions', { cwd: m, name: 'lambda-dir' });
  assert.ok(no.asks, JSON.stringify(no));
  const said = await okOwner('POST', `/launches/${encodeURIComponent(no.pane)}/keys`, { choice: 2 });
  assert.equal(said.state, 'ended', JSON.stringify(said));
  assert.match(said.why, /isn't trusted/);
  await until('its tmux session closed', () => tmux('has-session', '-t', '=lambda-dir').status !== 0);
  for (const n of ['iota-dir', 'kappa-dir']) tmux('kill-session', '-t', `=${n}`);
});

test('the owner\'s console: every session says where it runs, the screen comes as drawn, and keys go in as typed at the keyboard', { skip: !hasTmux, timeout: 60_000 }, async () => {
  const all = await okOwner('GET', '/sessions');
  const me = all.machines[0];
  assert.deepEqual({ ...me, id: null, name: null }, { id: null, name: null, here: true, online: true, sessions: all.sessions.length, shares: true });
  assert.deepEqual(all.machines.length, 1, 'no machine synced here');
  assert.deepEqual(await okOwner('GET', '/machines'), { machines: all.machines }, 'the machines on their own, as the list has them');
  const notYours = await api('GET', '/machines');
  assert.equal(notYours.status, 403, 'the director is never shown the machines');
  assert.ok(all.sessions.length && all.sessions.every((s) => s.machine.here === true && s.machine.id === me.id && s.machine.name === me.name), JSON.stringify(all.sessions));
  assert.equal((await ok('GET', '/sessions')).machines, undefined, 'the director is shown this machine\'s sessions as before');
  // Where each one's pane is, for a terminal of the owner's own: tmux's socket and the pane's id. The director is never told.
  for (const s of all.sessions) {
    const [socket, pane] = tmux('display-message', '-p', '-t', `=${s.tmux}:`, '#{socket_path} #{pane_id}').stdout.trim().split(' ');
    assert.deepEqual([s.socket, s.pane], [socket, pane], `${s.tmux}: ${JSON.stringify(s)}`);
    assert.match(s.pane, /^%\d+$/);
  }
  assert.ok((await ok('GET', '/sessions')).sessions.every((s) => !('socket' in s) && !('pane' in s)), 'not in the director\'s list');
  const one = all.sessions.find((s) => s.id === t.alpha);
  assert.deepEqual([(await okOwner('GET', `/sessions/${t.alpha}`)).pane, one.pane.length > 1], [one.pane, true]);
  assert.ok(!('pane' in await ok('GET', `/sessions/${t.alpha}`)), 'nor in what it is told of one');

  // The screen as drawn, colours and all, beside the text as before.
  const plain = await okOwner('GET', `/sessions/${t.alpha}/screen`);
  assert.equal(plain.ansi, undefined);
  assert.deepEqual(Object.keys(plain), ['text', 'choices']);
  await until('its input box empty, so its placeholder shows dim', async () => (await okOwner('GET', `/sessions/${t.alpha}`)).state === 'idle');
  const drawn = await until('the dim placeholder', async () => { const x = await okOwner('GET', `/sessions/${t.alpha}/screen?ansi=1`); return /\x1b\[[0-9;]*2m/.test(x.ansi) && x; });
  assert.ok(!drawn.text.includes('\x1b'), 'the text stays plain');
  assert.match(drawn.text, /fake · idle/);
  assert.deepEqual(drawn.choices, []);

  // Text as it is - a semicolon at its end too, which tmux would otherwise take as its own - and keys by name, in order.
  const alphaT = transcriptOf(t.alphaCwd, t.alpha);
  const posts = slack.posts().length;
  assert.deepEqual(await okOwner('POST', `/sessions/${t.alpha}/input`, { seq: [
    { text: 'typed at' }, { text: ' the keys;' }, { keys: ['bspace'] }, { text: ';;' }, { keys: ['enter'] },
  ] }), { ok: true });
  await until('it typed', () => prompts(alphaT).includes('typed at the keys;;'));
  // Shown in its thread as typed at the terminal, since it was; nothing else is posted for it.
  await until('the turn in its thread', () => inThread(t.alphaThread).find((p) => /at the terminal: “typed at the keys;;”/.test(blocksText(p))));
  assert.ok(!slack.posts().slice(posts).some((p) => /you, in Overlook/.test(blocksText(p))), 'nothing posted as the owner\'s');
  // A message ending in a semicolon arrives whole, however it is sent.
  await until('idle', async () => (await okOwner('GET', `/sessions/${t.alpha}`)).state === 'idle');
  await okOwner('POST', `/sessions/${t.alpha}/type`, { text: 'ends in a semicolon;' });
  await until('the semicolon kept', () => prompts(alphaT).includes('ends in a semicolon;'));
});

test('the owner\'s console refuses what the keyboard can\'t take: control characters, Ctrl-C, too much, and a session it can\'t type into', { skip: !hasTmux, timeout: 60_000 }, async () => {
  const refused = async (seq, status, why, as = asOwner) => {
    const r = await as('POST', `/sessions/${t.alpha}/input`, { seq });
    assert.equal(r.status, status, `${JSON.stringify(seq).slice(0, 80)}: ${JSON.stringify(r.body)}`);
    assert.match(r.body.error, why);
  };
  await refused([{ text: 'x' }], 403, /only the owner/, (m, p, b) => api(m, p, b));
  await refused([{ text: 'two\nlines' }], 400, /printable characters only/);
  await refused([{ text: '\x1b[A' }], 400, /printable characters only/);
  await refused([{ text: 'tab\there' }], 400, /printable characters only/);
  await refused([{ keys: ['ctrl-c'] }], 400, /Ctrl-C/);
  await refused([{ keys: ['up', 'nonsense'] }], 400, /is not a key/);
  await refused([], 400, /seq/);
  await refused('abc', 400, /seq/);
  await refused([{ text: 'a', keys: ['enter'] }], 400, /\{ text \} or \{ keys \}/);
  await refused([{ text: '' }], 400, /some text/);
  await refused(Array(51).fill({ text: 'a' }), 400, /at most 50 items/);
  await refused([{ text: 'a'.repeat(2000) }, { text: 'b'.repeat(2001) }], 400, /at most 4000 characters/);
  assert.equal((await asOwner('POST', '/sessions/nope/input', { seq: [{ text: 'x' }] })).status, 404);
  assert.ok(!prompts(transcriptOf(t.alphaCwd, t.alpha)).some((p) => /two|tab|nonsense/.test(p)), 'nothing refused was typed');

  // Claude in its pane, but not in charge of it: a job in the background of the pane's shell.
  const cwd = path.join(home, 'work', 'mu');
  fs.mkdirSync(cwd, { recursive: true });
  const pidFile = path.join(root, 'mu.pid');
  const pane = tmux('new-session', '-d', '-P', '-F', '#{pane_id}', '-s', 'mu', '-c', cwd, `sh -c 'set -m; sleep 300 & echo $! > ${pidFile}; exec sleep 301'`).stdout.trim();
  const pid = Number(await until('the job', () => { try { return fs.readFileSync(pidFile, 'utf8').trim(); } catch { return null; } }));
  const id = 'eeeeeeee-1111-2222-3333-444444444444';
  const reg = path.join(prof, 'sessions', `${pid}.json`);
  fs.writeFileSync(reg, JSON.stringify({ pid, sessionId: id, cwd, kind: 'interactive', tmux: `mu:@0.${pane}`, status: 'idle', startedAt: Date.now(), updatedAt: Date.now() }));
  try {
    const mu = await until('it listed, not controllable', async () => { const x = await asOwner('GET', `/sessions/${id}`); return x.status === 200 && x.body; });
    assert.equal(mu.controllable, false);
    const r = await asOwner('POST', `/sessions/${id}/input`, { seq: [{ text: 'never typed' }] });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error, /can't type into it: something else has its pane/);
  } finally {
    fs.rmSync(reg, { force: true });
    try { process.kill(pid); } catch { /* gone */ }
    tmux('kill-session', '-t', '=mu');
  }
});
