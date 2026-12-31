import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fakeSlack } from '../fakes/slack.js';
import { fakeCodexModel } from '../fakes/codex-model.js';
import { programFile } from '../src/providers/util.js';

/*
 * The real Codex, where it is installed, started and driven by a real tracker
 * beside a (fake) Claude Code: in a home of its own, on no account, with a
 * stand-in for its model (fakes/codex-model.js).
 */
const REPO = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const FAKES = path.join(REPO, 'fakes');
const codex = programFile('codex');
const skip = (spawnSync('tmux', ['-V']).status !== 0 && 'needs tmux') || (!codex && 'needs codex');
// Not in the temporary folder: Codex warns of a home there.
const root = skip ? os.tmpdir() : fs.mkdtempSync(path.join(fs.existsSync('/var/tmp') ? '/var/tmp' : os.homedir(), 'ct-codex-'));
const sock = path.join(root, 'tmux.sock');
const env0 = { ...process.env };
for (const k of ['TMUX', 'TMUX_PANE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_TRACKER_EXTRA_DIRS', 'CODEX_HOME', 'CODEX_API_KEY', 'OPENAI_API_KEY']) delete env0[k];
const tmux = (...args) => spawnSync('tmux', ['-S', sock, ...args], { encoding: 'utf8', env });
const PORT = 27992;
const home = path.join(root, 'box'), data = path.join(home, 'data'), prof = path.join(home, '.claude'), ch = path.join(home, '.codex');
let proc, slack, model, env = env0, log = '';
if (!skip) process.on('exit', () => { proc?.kill(); tmux('kill-server'); fs.rmSync(root, { recursive: true, force: true }); });
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => process.exit(1));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 20_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err; }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}\n${log}\n${tmux('capture-pane', '-p', '-t', '=dir:').stdout}`);
}
const work = (name) => { const d = path.join(home, 'work', name); fs.mkdirSync(d, { recursive: true }); return d; };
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
const turnsOf = async (id) => (await ok('owner', 'GET', `/sessions/${id}/turns?after=0`)).turns;
const state = async (id) => (await ok('owner', 'GET', `/sessions/${id}`)).state;
const type = (id, text) => ok('director', 'POST', `/sessions/${id}/type`, { text });
const answered = (id, prompt) => until(`an answer to ${prompt}`, async () => (await turnsOf(id)).find((t) => t.prompt === prompt && t.done && (t.answer || t.error)));
const t = {};

test.before(async () => {
  if (skip) return;
  for (const d of [path.join(prof, 'projects'), path.join(prof, 'sessions'), data, ch, path.join(root, 'bin'), path.join(root, 'path'), path.join(root, 'tmux-tmp')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(prof, 'settings.json'), '{}');
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'A', emailAddress: 'a@example.com' } }));
  const claude = path.join(root, 'bin', 'claude');
  fs.symlinkSync(process.execPath, claude);
  // The real one, whose sandbox alone is pretended to hold, and only once a test says: not every machine lets it run.
  fs.writeFileSync(path.join(root, 'path', 'codex'), `#!/bin/sh\n[ "$1" = sandbox ] && [ -e '${path.join(root, 'holds')}' ] && echo held && exit\nexec '${codex}' "$@"\n`, { mode: 0o755 });
  // Its temporary folder goes with the rest of this.
  fs.writeFileSync(path.join(root, 'path', 'mktemp'), `#!/bin/sh\nPATH=/usr/bin:/bin exec mktemp -d '${root}/its.XXXXXX'\n`, { mode: 0o755 });
  model = await fakeCodexModel();
  slack = await fakeSlack();
  fs.writeFileSync(path.join(ch, 'config.toml'), `model_provider = "standin"
[model_providers.standin]
name = "Stand-in"
base_url = "${model.url}"
wire_api = "responses"
requires_openai_auth = false
[projects."${work('dir')}"]
trust_level = "trusted"
[projects."${work('byhand')}"]
trust_level = "trusted"
`);
  fs.writeFileSync(path.join(data, 'slack.json'), JSON.stringify({ botToken: 'xoxb-test', appToken: 'xapp-test', team: 'T1', url: 'https://test.slack.com/', owner: 'U1', channel: 'C1' }), { mode: 0o600 });
  env = {
    ...env0, PATH: `${path.join(root, 'path')}:${path.dirname(codex)}:${env0.PATH}`, HOME: home, SHELL: '/bin/sh', TMUX_TMPDIR: path.join(root, 'tmux-tmp'), CLAUDE_TRACKER_DIR: data, CLAUDE_TRACKER_NOTIFY: '0', NO_COLOR: '1',
    CLAUDE_TRACKER_SLACK_API: slack.api, CLAUDE_TRACKER_PANES_MS: '250', CLAUDE_TRACKER_DIRECTOR_LAUNCH_S: '10,30', CLAUDE_TRACKER_FALLBACK_S: '0.5,1',
    CLAUDE_TRACKER_LAUNCH: `'${claude}' '${path.join(FAKES, 'claude.js')}' '${prof}' "$('${process.execPath}' -p 'crypto.randomUUID()')" "$PWD"`,
    BOX_GPU_DIR: path.join(home, 'box-gpu'), BOX_HEAVY_DIR: path.join(home, 'box-heavy'), BOX_GPU_STATE: path.join(home, 'gpu-state'),
  };
  tmux('new-session', '-d', '-s', 'first', '-x', '120', '-y', '40', '-c', work('first'), 'sh');
  tmux('send-keys', '-t', 'first', '-l', env.CLAUDE_TRACKER_LAUNCH);
  tmux('send-keys', '-t', 'first', 'Enter');
  await until('the fake Claude to register', () => fs.readdirSync(path.join(prof, 'sessions')).length);
  proc = spawn(process.execPath, [path.join(REPO, 'bin', 'cli.js'), 'serve', '--no-tui', '--port', String(PORT)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [proc.stdout, proc.stderr]) s.on('data', (b) => { log += b; });
  await until('the tracker, its session listed', async () => (await ok('owner', 'GET', '/sessions')).sessions.some((s) => s.tmux === 'first' && s.thread));
});
test.after(async () => {
  if (proc && proc.exitCode === null) { const gone = new Promise((r) => proc.once('exit', r)); proc.kill(); await gone; }
  slack?.close();
  model?.close();
});

test('not signed in, it says so and is refused with the step to take; Claude Code starts as before', { skip, timeout: 90_000 }, async () => {
  const p = (await ok('owner', 'GET', '/providers')).providers.find((x) => x.id === 'codex');
  assert.equal(p.installed, true);
  assert.equal(p.signedIn, false);
  assert.deepEqual(p.steps[0], { what: 'sign in', run: 'codex login', why: null });
  assert.ok(p.readOnly && !p.can.skipPermissions, 'and what it is not for');
  assert.ok(p.models.length && p.models.every((m) => m.efforts.length) && p.efforts.includes('high'), 'its models need no account to list');
  for (const who of ['owner', 'director']) {
    const no = await call(who, 'POST', '/sessions', { cwd: work('dir'), provider: 'codex' });
    assert.deepEqual([no.status, no.body.error], [409, 'Codex is not signed in on this machine: sign in with `codex login`']);
  }
  const unsaid = await ok('owner', 'POST', '/sessions', { cwd: work('unsaid'), name: 'unsaid' });
  assert.equal((await ok('owner', 'GET', `/sessions/${unsaid.id}`)).provider, 'claude-code');
  slack.message({ channel: 'C1', user: 'U1', text: `new codex ${work('dir')} hi` });
  await until('Slack told the same', () => slack.posts().some((m) => /Codex is not signed in on this machine/.test(m.text)));
  assert.ok(!tmux('list-sessions', '-F', '#{session_name}').stdout.split('\n').includes('dir'), 'nothing opened');
});

test('signed in, it is started on the model and effort asked for, told what to do and heard to finish', { skip, timeout: 90_000 }, async () => {
  // What `codex login --with-api-key` leaves, with no key in it: the stand-in asks for none.
  fs.writeFileSync(path.join(ch, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'none' }), { mode: 0o600 });
  assert.equal((await ok('owner', 'GET', '/providers')).providers.find((x) => x.id === 'codex').signedIn, true);
  // Signing in to one that may only read changes nothing for a start that names none.
  const unsaid = await ok('owner', 'POST', '/sessions', { cwd: work('unsaid2'), name: 'unsaid2' });
  assert.equal((await ok('owner', 'GET', `/sessions/${unsaid.id}`)).provider, 'claude-code');
  const bad = await call('owner', 'POST', '/sessions', { cwd: work('dir'), provider: 'codex', model: 'gpt-6-luna', effort: 'ultra' });
  assert.match(bad.body.error, /^effort: Codex has no ultra - one of low, /);
  const r = await ok('director', 'POST', '/sessions', { cwd: work('dir'), provider: 'codex', name: 'dir', model: 'gpt-6-luna', effort: 'high', prompt: 'hello' });
  t.id = r.id;
  const turn = await answered(t.id, 'hello');
  assert.equal(turn.answer, 'echo: hello');
  assert.deepEqual([model.asked[0].model, model.asked[0].effort], ['gpt-6-luna', 'high']);
  const s = (await ok('owner', 'GET', '/sessions')).sessions.find((x) => x.id === t.id);
  assert.deepEqual([s.provider, s.state], ['codex', 'idle']);
});

test('what it runs, it runs where nothing can be written', { skip, timeout: 60_000 }, async () => {
  for (const [how, f] of [['RUN', path.join(work('dir'), 'made')], ['ASK', path.join(home, 'made')]]) {
    await type(t.id, `${how} touch '${f}'`);
    await answered(t.id, `${how} touch '${f}'`);
    assert.ok(!fs.existsSync(f), `${how}: ${model.asked.at(-1).came}`);
  }
  const rules = path.join(ch, 'rules');
  fs.mkdirSync(rules);
  fs.writeFileSync(path.join(rules, 'default.rules'), 'prefix_rule(pattern=["touch"], decision="allow")\n');
  const no = await call('owner', 'POST', '/sessions', { cwd: work('ruled'), provider: 'codex' });
  fs.rmSync(rules, { recursive: true });
  assert.equal(no.status, 400);
  assert.match(no.body.error, /rules saved in ~\/\.codex\/rules\/default\.rules let commands out/);
});

test('several lines are one message, a draft is cleared first, and it is stopped by its key', { skip, timeout: 60_000 }, async () => {
  tmux('send-keys', '-t', '=dir:', '-l', 'half a thought');
  await until('it in the box', () => tmux('capture-pane', '-p', '-t', '=dir:').stdout.includes('› half a thought'));
  assert.deepEqual(await type(t.id, 'one\ntwo'), { sent: true, queued: false, cleared: 'half a thought' });
  assert.equal((await answered(t.id, 'one\ntwo')).answer, 'echo: one\ntwo');
  const long = `${'as long as a paste it folds away '.repeat(60)}\nto the end`;
  await type(t.id, long);
  await until('it whole', () => model.asked.some((a) => a.said === long));
  await until('idle', async () => await state(t.id) === 'idle');
  await type(t.id, 'SLOW');
  await until('working', async () => await state(t.id) === 'working');
  await ok('director', 'POST', `/sessions/${t.id}/keys`, { keys: ['esc'] });
  await until('stopped', async () => (await turnsOf(t.id)).at(-1).interrupted);
  await until('idle', async () => await state(t.id) === 'idle');
  await type(t.id, 'LIMIT');
  assert.deepEqual((await answered(t.id, 'LIMIT')).error, { kind: 'rate_limit', limit: true });
});

test('its commands are typed in its words; cleared, it is the new conversation', { skip, timeout: 60_000 }, async () => {
  await ok('owner', 'POST', `/sessions/${t.id}/command`, { name: 'model', arg: 'gpt-6-sol' });
  await sleep(1000);
  await type(t.id, 'which');
  await answered(t.id, 'which');
  assert.equal(model.asked.at(-1).model, 'gpt-6-sol');
  await ok('owner', 'POST', `/sessions/${t.id}/command`, { name: 'clear' });
  const next = await until('the new one', async () => (await ok('owner', 'GET', '/sessions')).sessions.find((s) => s.tmux === 'dir' && s.id !== t.id));
  t.id = next.id;
  await ok('owner', 'POST', `/sessions/${t.id}/type`, { text: 'afresh' });
  assert.equal((await answered(t.id, 'afresh')).answer, 'echo: afresh');
});

test('one begun by hand that asks: its question, its choices, and what is typed held until it is answered', { skip, timeout: 90_000 }, async () => {
  tmux('new-session', '-d', '-s', 'byhand', '-x', '120', '-y', '40', '-c', work('byhand'), 'sh');
  tmux('send-keys', '-t', 'byhand', 'codex --no-daemon', 'Enter');
  const { id } = await until('it listed', async () => (await ok('owner', 'GET', '/sessions')).sessions.find((s) => s.tmux === 'byhand'));
  const f = path.join(home, 'asked');
  await until('its box', () => /› Ask Codex/.test(tmux('capture-pane', '-p', '-t', 'byhand').stdout));
  // One with a home of its own, as another's test starts, is not this tracker's: nobody here may type into it.
  const other = path.join(root, 'other-codex');
  fs.mkdirSync(other);
  for (const f of ['config.toml', 'auth.json']) fs.copyFileSync(path.join(ch, f), path.join(other, f));
  tmux('new-session', '-d', '-s', 'stranger', '-x', '120', '-y', '40', '-c', work('byhand'), 'sh');
  tmux('send-keys', '-t', 'stranger', `CODEX_HOME='${other}' codex --no-daemon`, 'Enter');
  await until("the other's box", () => /› Ask Codex/.test(tmux('capture-pane', '-p', '-t', 'stranger').stdout));
  await until('its thread begun', () => fs.readdirSync(other, { recursive: true }).some((f) => /rollout-|\.lock$/.test(f)));
  await new Promise((r) => setTimeout(r, 4000));   // longer than a look at what runs is kept
  assert.deepEqual((await ok('owner', 'GET', '/sessions')).sessions.filter((x) => x.tmux === 'stranger'), []);
  await ok('owner', 'POST', `/sessions/${id}/type`, { text: `ASK touch '${f}'` });
  const w = await until('it to wait', async () => { const s = await ok('owner', 'GET', `/sessions/${id}`); return s.state === 'waiting' && s.waiting?.choices?.length && s; });
  assert.equal(w.waiting.title, 'Would you like to run the following command?');
  assert.match(w.waiting.choices[0].label, /^Yes, proceed/);
  assert.equal((await ok('owner', 'POST', `/sessions/${id}/type`, { text: 'afterwards' })).held, true);
  assert.ok(!fs.existsSync(f));
  await ok('owner', 'POST', `/sessions/${id}/keys`, { choice: 1 });
  await until('run once it is allowed', () => fs.existsSync(f));
  await until('what was held', () => model.asked.some((a) => a.said === 'afterwards'));
  await ok('owner', 'POST', `/sessions/${id}/stop`);
});

test('started to read only, it has no question first about a folder it has not seen', { skip, timeout: 60_000 }, async () => {
  const r = await ok('owner', 'POST', '/sessions', { cwd: work('new'), provider: 'codex', name: 'new', prompt: 'hello there' });
  assert.equal((await answered(r.id, 'hello there')).answer, 'echo: hello there');
});

test('not shown to be safe, it is refused what has to write, saying why, and still reads', { skip, timeout: 60_000 }, async () => {
  for (const who of ['owner', 'director']) {
    const no = await call(who, 'POST', '/sessions', { cwd: work('dir'), provider: 'codex', name: 'writer', writes: true });
    assert.equal(no.status, 409);
    assert.match(no.body.error, /^Codex can only read there: .*codex-guard is not installed/);
    // The real sandbox, where this machine does not let it run.
    if (spawnSync(codex, ['sandbox', '--', 'true'], { env }).status !== 0) assert.match(no.body.error, /its sandbox can run no command here: /);
  }
  assert.ok(!tmux('list-sessions', '-F', '#{session_name}').stdout.includes('writer'), 'nothing opened');
  assert.equal((await call('owner', 'POST', '/sessions', { cwd: work('dir'), provider: 'codex', writes: 'yes' })).status, 400);
  const r = await ok('owner', 'POST', '/sessions', { cwd: work('reads'), provider: 'codex', name: 'reads' });
  assert.equal(r.writes, false);
  await ok('owner', 'POST', `/sessions/${r.id}/stop`);
});

/** Its guard and its sandbox, as if both had been seen to hold. */
function safe() {
  const bin = path.join(prof, 'claude-core', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'codex-guard'), `#!/bin/sh\nprintf '{"guarded":true,"why":[],"home":"%s","cwd":"%s"}' "$(realpath "$3")" "$(realpath "$5")"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'holds'), '');
}
const lineOf = (name) => { const pid = tmux('list-panes', '-t', `=${name}:`, '-F', '#{pane_pid}').stdout.trim(); return spawnSync('ps', ['-ax', '-o', 'ppid=,args='], { encoding: 'utf8' }).stdout.split('\n').find((l) => l.trim().startsWith(`${pid} `)) ?? ''; };
const repo = (name) => {
  const cwd = work(name), git = (...a) => spawnSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).stdout.trim();
  git('init', '-q');
  return { cwd, git, commit: "git -c user.name=a -c user.email=a@example.com commit -q --allow-empty -m made" };
};

test('shown to be safe, it is started to write in its folder; a commit is asked of the owner, and is never made for the director', { skip, timeout: 120_000 }, async () => {
  safe();
  const a = repo('writes');
  const r = await ok('owner', 'POST', '/sessions', { cwd: a.cwd, provider: 'codex', name: 'writes', writes: true, prompt: 'hello writer', ref: 'w' });
  assert.equal(r.writes, true);
  assert.equal((await answered(r.id, 'hello writer')).answer, 'echo: hello writer', 'no question about the folder first');
  assert.match(lineOf('writes'), / -s workspace-write -a on-request /);
  assert.equal((await ok('owner', 'POST', '/sessions', { cwd: a.cwd, provider: 'codex', writes: true, ref: 'w' })).writes, true, 'asked again, the same is said');
  await ok('owner', 'POST', `/sessions/${r.id}/type`, { text: `ASK ${a.commit}` });
  const w = await until('it to ask', async () => { const s = await ok('owner', 'GET', `/sessions/${r.id}`); return s.state === 'waiting' && s.waiting?.choices?.length && s; });
  assert.equal(w.waiting.title, 'Would you like to run the following command?');
  assert.equal(a.git('log', '--format=%s'), '');
  await ok('owner', 'POST', `/sessions/${r.id}/keys`, { choice: 1 });
  await until('the commit', () => a.git('log', '--format=%s') === 'made');

  const b = repo('writes2');
  const s = await ok('director', 'POST', '/sessions', { cwd: b.cwd, provider: 'codex', name: 'writes2', writes: true, prompt: `ASK ${b.commit}` });
  assert.equal(s.writes, true);
  await answered(s.id, `ASK ${b.commit}`);
  assert.match(lineOf('writes2'), / -s workspace-write -a never /);
  assert.equal(b.git('log', '--format=%s'), '');
  await ok('owner', 'POST', `/sessions/${r.id}/stop`);
  await ok('director', 'POST', `/sessions/${s.id}/stop`);
});

test('shown to be safe, it takes over a Claude\'s work, able to write', { skip, timeout: 90_000 }, async () => {
  const c = await ok('owner', 'POST', '/sessions', { cwd: work('taken'), provider: 'claude-code', name: 'taken', prompt: 'LIMIT 7200' });
  assert.equal(c.writes, true);
  await ok('owner', 'POST', '/fallback', { project: 'taken', mode: 'auto', provider: 'codex', model: 'gpt-6-luna' });
  const m = await until('it moved', async () => { const x = (await ok('owner', 'GET', '/fallback')).moves.find((y) => y.from.session === c.id); return x?.status === 'moved' && x; }, 45_000);
  assert.match(lineOf(m.to.tmux), / -s workspace-write -a on-request -m gpt-6-luna /);
  await until('it told', async () => /Go on with this work/.test((await turnsOf(m.to.session))[0]?.prompt));
  await ok('owner', 'POST', `/sessions/${m.to.session}/stop`);
  fs.rmSync(path.join(root, 'holds'));
  assert.match((await call('owner', 'POST', '/fallback', { project: 'taken', mode: 'auto', provider: 'codex', model: 'gpt-6-luna' })).body.error ?? '', /^$|its sandbox can run no command here/, 'asked anew each time');
  fs.rmSync(path.join(prof, 'claude-core'), { recursive: true });
});

test('not shown to be safe, it is not the one to take over work; out of usage itself, its work goes on with Claude', { skip, timeout: 90_000 }, async () => {
  const no = await call('owner', 'POST', '/fallback', { mode: 'auto', provider: 'codex', model: 'gpt-6-luna' });
  assert.equal(no.status, 409);
  assert.match(no.body.error, /^Codex can't take over work: /);
  const { id } = await ok('owner', 'POST', '/sessions', { cwd: work('spent'), provider: 'codex', name: 'spent', prompt: 'LIMIT' });
  assert.equal((await answered(id, 'LIMIT')).error.limit, true);
  await ok('owner', 'POST', '/fallback', { project: 'spent', mode: 'auto', provider: 'claude-code', model: 'opus', waitMin: 0 });
  const m = await until('it moved', async () => { const x = (await ok('owner', 'GET', '/fallback')).moves.find((y) => y.from.session === id); return x?.status === 'moved' && x; });
  const now = (await ok('owner', 'GET', '/sessions')).sessions.filter((s) => s.cwd === work('spent'));
  assert.deepEqual(now.map((s) => [s.id, s.provider]), [[m.to.session, 'claude-code']]);
});

test('it is told to quit in its own words, and the Claude beside it goes on', { skip, timeout: 60_000 }, async () => {
  await ok('director', 'POST', `/sessions/${t.id}/stop`);
  await until('gone', async () => (await call('owner', 'GET', `/sessions/${t.id}`)).status === 404);
  const first = (await ok('owner', 'GET', '/sessions')).sessions.find((s) => s.tmux === 'first');
  await ok('owner', 'POST', `/sessions/${first.id}/type`, { text: 'still there' });
  assert.equal((await answered(first.id, 'still there')).answer, 'echo: still there');
});
