import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fakeSlack } from '../fakes/slack.js';
import { holds } from '../fakes/fixture.js';
import { choicesIn } from '../src/providers/claude.js';
import { checkChoices } from '../src/providers/index.js';

/*
 * Two providers' sessions driven side by side by one real tracker: Claude Code
 * (the fake terminal UI) and Pal, a made-up agent that does everything its own
 * way (fakes/pal.js) and is known to the tracker only by its `session`
 * (fakes/pal-provider.js). What works for Pal here works through the interface
 * alone. What a dashboard asks to offer a choice between them is kept in
 * fixtures/providers-api.json, which other programs build against.
 */
const REPO = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const FAKES = path.join(REPO, 'fakes');
const skip = spawnSync('tmux', ['-V']).status !== 0 && 'needs tmux';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-session-'));
const sock = path.join(root, 'tmux.sock');
const env0 = { ...process.env };
for (const k of ['TMUX', 'TMUX_PANE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_TRACKER_EXTRA_DIRS']) delete env0[k];
env0.TMUX_TMPDIR = path.join(root, 'tmux-tmp');
fs.mkdirSync(env0.TMUX_TMPDIR);
const tmux = (...args) => spawnSync('tmux', ['-S', sock, ...args], { encoding: 'utf8', env: env0 });
let proc, slack, env, log = '';
process.on('exit', () => { proc?.kill(); tmux('kill-server'); fs.rmSync(root, { recursive: true, force: true }); });
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => process.exit(1));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 60_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err; }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}\n${log}`);
}

const PORT = 27981;
const home = path.join(root, 'box'), data = path.join(home, 'data'), prof = path.join(home, '.claude'), pal = path.join(home, 'pal');
const work = (name) => { const d = path.join(home, 'work', name); fs.mkdirSync(d, { recursive: true }); return d; };
const bin = (name) => path.join(root, 'bin', name);
const uuid = `$('${process.execPath}' -p 'crypto.randomUUID()')`;
const CLAUDE = `'${bin('claude')}' '${path.join(FAKES, 'claude.js')}' '${prof}' "${uuid}" "$PWD"`;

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
const kept = {};
/** One worth keeping: asked, checked, and recorded under a name. */
async function rec(name, who, method, p, body, status = 200) {
  const r = await call(who, method, p, body);
  assert.equal(r.status, status, `${name}: ${JSON.stringify(r.body)}`);
  kept[name] = { key: who, method, path: `/api/director${p}`, ...(body ? { body } : {}), status, response: r.body };
  return r.body;
}
const event = (what, pred) => until(what, async () => (await ok('director', 'GET', '/events?after=0')).events.find(pred));
const said = (id) => { try { return fs.readFileSync(path.join(pal, 'talks', `${id}.ndjson`), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
const told = (id, who = 'me') => said(id).filter((e) => e.who === who).map((e) => e.what);
const state = async (id) => (await ok('owner', 'GET', `/sessions/${id}`)).state;
const threadOf = async (id) => (await until('its thread', async () => (await ok('owner', 'GET', `/sessions/${id}`)).thread)).match(/\/p(\d+)$/)[1].replace(/(\d{6})$/, '.$1');
const text = (m) => JSON.stringify(m?.blocks ?? []) + (m?.text ?? '');
const inThread = (ts) => slack.posts().filter((p) => p.thread_ts === ts).map(text).join('\n');
const buttons = (m) => m.blocks.filter((b) => b.type === 'actions').flatMap((b) => b.elements);
const t = {};
const CODEX_MODEL = (slug, ...efforts) => ({ slug, display_name: slug.toUpperCase(), visibility: 'list', supported_reasoning_levels: efforts.map((effort) => ({ effort })) });
// As Claude Code 2.1.358 prints it.
const HELP = `Usage: claude [options] [command] [prompt]

Options:
  --effort <level>                      Effort level for the current session
                                        (low, medium, high, xhigh, max)
  --environment <environment_id>        Create a new cloud session that runs on
                                        the given self-hosted environment
                                        (ccpool_...).
  --fallback-model <model>              Models to fall back to when the main
                                        model is busy or unavailable
  --model <model>                       Model for the current session. Use an
                                        alias for the latest model (e.g.
                                        'fable', 'opus', or 'sonnet') or a
                                        model's full name.
  -n, --name <name>                     Set a display name for this session
`;

test.before(async () => {
  if (skip) return;
  for (const d of [path.join(prof, 'projects'), path.join(prof, 'sessions'), data, pal, path.join(root, 'bin')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(prof, 'settings.json'), '{}');
  fs.writeFileSync(path.join(home, '.claude.json'), '{}');
  for (const n of ['claude', 'pal']) fs.symlinkSync(process.execPath, bin(n));
  // The program a start would find, asked only what it takes.
  fs.mkdirSync(path.join(root, 'path'));
  fs.writeFileSync(path.join(root, 'path', 'claude'), `#!/bin/sh\n[ "$*" = --help ] || exit 9\ncat <<'EOF'\n${HELP}EOF\n`, { mode: 0o755 });
  // Codex as it is with no one signed in; test/codex-e2e.test.js has the real one.
  fs.writeFileSync(path.join(root, 'path', 'codex'), `#!/bin/sh\ncase "$*" in\n  "debug models") echo '${JSON.stringify({ models: [CODEX_MODEL('gpt-a', 'low', 'high', 'max'), CODEX_MODEL('gpt-b', 'low', 'high')] })}' ;;\n  "sandbox -- true") echo 'bwrap: Operation not permitted' >&2; exit 1 ;;\n  *) exit 1 ;;\nesac\n`, { mode: 0o755 });
  slack = await fakeSlack();
  fs.writeFileSync(path.join(data, 'slack.json'), JSON.stringify({ botToken: 'xoxb-test', appToken: 'xapp-test', team: 'T1', url: 'https://test.slack.com/', owner: 'U1', channel: 'C1' }), { mode: 0o600 });
  // One of the owner's, there first, on the tmux server the starts then share.
  tmux('new-session', '-d', '-s', 'first', '-x', '120', '-y', '40', '-c', work('first'), 'sh');
  tmux('send-keys', '-t', 'first', '-l', CLAUDE);
  tmux('send-keys', '-t', 'first', 'Enter');
  await until('the fake Claude to register', () => fs.readdirSync(path.join(prof, 'sessions')).length);
  // ssh, as far as a machine to sync with needs it: its command, run here.
  const ssh = path.join(root, 'ssh');
  fs.writeFileSync(ssh, '#!/bin/sh\nwhile [ $# -gt 1 ]; do shift; done\nexec sh -c "$1"\n', { mode: 0o755 });
  env = {
    ...env0, PATH: `${path.join(root, 'path')}:${env0.PATH}`, HOME: home, CLAUDE_TRACKER_DIR: data, CLAUDE_TRACKER_NOTIFY: '0', NO_COLOR: '1', CLAUDE_TRACKER_SLACK_API: slack.api, CLAUDE_TRACKER_SSH: ssh,
    CLAUDE_TRACKER_PANES_MS: '250', CLAUDE_TRACKER_LAUNCH: CLAUDE, CLAUDE_TRACKER_DIRECTOR_LAUNCH_S: '30,60',
    PAL_HOME: pal, PAL_LAUNCH: `PAL_HOME='${pal}' '${bin('pal')}' '${path.join(FAKES, 'pal.js')}'`,
    BOX_GPU_DIR: path.join(home, 'box-gpu'), BOX_HEAVY_DIR: path.join(home, 'box-heavy'), BOX_GPU_STATE: path.join(home, 'gpu-state'),
  };
  spawnSync(process.execPath, [path.join(REPO, 'bin', 'cli.js'), 'sync', 'name', 'box'], { env });
  proc = spawn(process.execPath, ['--import', path.join(FAKES, 'pal-provider.js'), path.join(REPO, 'bin', 'cli.js'), 'serve', '--no-tui', '--port', String(PORT)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [proc.stdout, proc.stderr]) s.on('data', (b) => { log += b; });
  await until('the tracker, its session listed', async () => (await ok('owner', 'GET', '/sessions')).sessions.some((s) => s.tmux === 'first' && s.thread));
});
test.after(async () => {
  if (proc && proc.exitCode === null) { const gone = new Promise((r) => proc.once('exit', r)); proc.kill(); await gone; }
  slack?.close();
});

test('with more than one to start, a start says which: none is taken for granted', { skip, timeout: 180_000 }, async () => {
  for (const who of ['director', 'owner']) {
    const unsaid = await call(who, 'POST', '/sessions', { cwd: work('pal') });
    assert.deepEqual([unsaid.status, unsaid.body.error], [400, 'provider: say which - claude-code, pal']);
    const unknown = await call(who, 'POST', '/sessions', { cwd: work('pal'), provider: 'nobody' });
    assert.deepEqual([unknown.status, unknown.body.error], [400, 'provider: one of claude-code, codex, pal']);
  }
  const never = await call('owner', 'POST', '/sessions', { cwd: work('pal'), provider: 'pal', skipPermissions: true });
  assert.deepEqual([never.status, never.body.error], [400, 'Pal always asks']);
});

/** The command line in a pane, as ps has it. */
const line = (name) => { const pid = tmux('list-panes', '-t', `=${name}:`, '-F', '#{pane_pid}').stdout.trim(); return spawnSync('ps', ['-ax', '-o', 'ppid=,args='], { encoding: 'utf8' }).stdout.split('\n').find((l) => l.trim().startsWith(`${pid} `)) ?? ''; };

test('what each provider takes is its own to say, and a start is held to it', { skip, timeout: 180_000 }, async () => {
  const { providers } = await rec('providers', 'owner', 'GET', '/providers');
  assert.deepEqual(providers, [
    { id: 'claude-code', label: 'Claude Code', installed: true, signedIn: null, steps: [], readOnly: null,
      models: [{ id: 'fable', label: 'Fable' }, { id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }], modelsComplete: false,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      can: { commands: ['compact', 'clear', 'model'], permissionModes: true, accounts: true, skipPermissions: true, board: true } },
    { id: 'codex', label: 'Codex', installed: true, signedIn: false,
      steps: [{ what: 'sign in', run: 'codex login', why: null }, { what: 'let its sandbox work: until then it can run no command', run: null, why: 'bwrap: Operation not permitted' }],
      readOnly: providers.find((p) => p.id === 'codex').readOnly,
      models: [{ id: 'gpt-a', label: 'GPT-A', efforts: ['low', 'high', 'max'] }, { id: 'gpt-b', label: 'GPT-B', efforts: ['low', 'high'] }], modelsComplete: true, efforts: ['low', 'high'],
      can: { commands: ['compact', 'clear', 'model'], permissionModes: false, accounts: false, skipPermissions: false, board: false } },
    { id: 'pal', label: 'Pal', installed: false, signedIn: null, steps: [], readOnly: null, models: [{ id: 'small', label: 'Pal Small' }, { id: 'large', label: 'Pal Large' }], modelsComplete: true,
      efforts: ['little', 'great'], can: { commands: [], permissionModes: false, accounts: false, skipPermissions: false, board: false } },
  ]);
  assert.deepEqual((await ok('director', 'GET', '/providers')).providers, providers);

  const cwd = work('choices');
  const no = async (name, body, error, who = 'owner') => assert.equal((await rec(`refused: ${name}`, who, 'POST', '/sessions', { cwd, ...body }, 400)).error, error);
  await no('no provider named, with more than one', {}, 'provider: say which - claude-code, pal');
  await no('a provider there is not', { provider: 'nobody' }, 'provider: one of claude-code, codex, pal');
  await no('an effort the provider lacks', { provider: 'claude-code', effort: 'great' }, 'effort: Claude has no great - one of low, medium, high, xhigh, max');
  await no('a model the provider lacks, where it says them all', { provider: 'pal', model: 'opus' }, 'model: Pal has no opus - one of small, large');
  await no('not a model name', { provider: 'claude-code', model: 'opus; ls' }, 'model: a model name, such as opus or claude-opus-5-5');
  await no('an effort the provider lacks, to the director', { provider: 'pal', effort: 'max', ref: 'job-0' }, 'effort: Pal has no max - one of little, great', 'director');
  assert.equal((await rec('refused: a provider no one is signed in to', 'owner', 'POST', '/sessions', { cwd, provider: 'codex' }, 409)).error, 'Codex is not signed in on this machine: sign in with `codex login`');
  assert.ok(!tmux('list-sessions', '-F', '#{session_name}').stdout.includes('choices'), 'nothing opened for any of them');

  // Each told its own way; a model Claude Code's list lacks goes through.
  const c = await rec('start with a provider, model and effort', 'owner', 'POST', '/sessions', { cwd, name: 'choice-claude', provider: 'claude-code', model: 'claude-next-9', effort: 'xhigh' });
  assert.match(line('choice-claude'), / --model claude-next-9 --effort xhigh$/);
  const p = await rec('start with another provider', 'director', 'POST', '/sessions', { cwd, name: 'choice-pal', provider: 'pal', model: 'large', effort: 'great', ref: 'job-c' });
  assert.match((await ok('director', 'GET', `/sessions/${p.id}/screen`)).text, /\(large, great care, ready\)/);
  const plain = await ok('owner', 'POST', '/sessions', { cwd, name: 'choice-none', provider: 'claude-code' });
  assert.ok(line('choice-none').endsWith(` ${cwd}`), 'neither asked for, neither said');

  // Whose each is, wherever a session is told of.
  const { sessions } = await ok('owner', 'GET', '/sessions');
  assert.deepEqual([c, p, plain].map((x) => sessions.find((s) => s.id === x.id).provider), ['claude-code', 'pal', 'claude-code']);
  await threadOf(p.id);   // Slack opens it in its own time
  assert.equal((await rec('a session', 'owner', 'GET', `/sessions/${p.id}`)).provider, 'pal');
  assert.equal((await ok('director', 'GET', '/sessions')).sessions.find((s) => s.id === p.id).provider, 'pal');
  const e = await event('its start', (x) => x.kind === 'started' && x.session === p.id);
  assert.equal(e.detail.provider, 'pal');
  assert.equal((await event('the other\'s', (x) => x.kind === 'started' && x.session === c.id)).detail.provider, 'claude-code');
  kept['event: started'] = { key: 'director', method: 'GET', path: '/api/director/events?after=<seq>', status: 200, response: { events: [e], next: e.seq } };
  for (const x of [c, p, plain]) await ok('owner', 'POST', `/sessions/${x.id}/stop`);
  await until('them gone', async () => (await ok('owner', 'GET', '/sessions')).sessions.every((s) => !/^choice-/.test(s.tmux)));
  for (const n of ['claude', 'pal', 'none']) tmux('kill-session', '-t', `=choice-${n}`);
});

test('a project\'s board goes with the sessions started there, told on the command line, where the provider can take it', { skip, timeout: 180_000 }, async () => {
  const repo = work('board-app'), tree = path.join(home, 'work', 'board-tree');
  const git = (...a) => assert.equal(spawnSync('git', ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...a]).status, 0);
  git('init', '-q'); git('commit', '-q', '--allow-empty', '-m', 'one'); git('worktree', 'add', '-q', '-b', 'side', tree);
  const start = async (who, name, body) => { const r = await ok(who, 'POST', '/sessions', { name: `board-${name}`, provider: 'claude-code', cwd: repo, ...body }); return { ...r, line: line(`board-${name}`) }; };
  const flags = ` --mcp-config ${path.join(data, 'board-mcp.json')} --settings ${path.join(data, 'board-settings.json')}`;
  const on = (is) => ok('owner', 'POST', '/board/settings', { project: 'board-app', on: is });

  const before = await start('owner', 'before', { model: 'opus' });
  assert.ok(before.line.endsWith(` ${repo} --model opus`), before.line);
  await on(true);
  const all = [before, await start('owner', 'owner', { model: 'opus' }), await start('director', 'tree', { cwd: tree, ref: 'job-b' }), await start('owner', 'other', { cwd: work('plain') }), await start('owner', 'pal', { provider: 'pal' })];
  assert.ok(all[1].line.endsWith(` ${repo} --model opus${flags}`), all[1].line);
  assert.ok(all[2].line.endsWith(` ${tree}${flags}`), 'a worktree is its project');
  assert.ok(all[3].line.endsWith(` ${work('plain')}`), 'another project has none');
  assert.ok(!all[4].line.includes('board-mcp'), 'nor one that can\'t take it');
  await on(false);
  all.push(await start('owner', 'after', {}));
  assert.ok(all[5].line.endsWith(` ${repo}`), all[5].line);
  assert.equal(spawnSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' }).stdout, '', 'nothing is put in the project');
  for (const x of all) await ok('owner', 'POST', `/sessions/${x.id}/stop`);
  await until('them gone', async () => (await ok('owner', 'GET', '/sessions')).sessions.every((s) => !/^board-/.test(s.tmux)));
  for (const n of ['before', 'owner', 'tree', 'other', 'pal', 'after']) tmux('kill-session', '-t', `=board-${n}`);
});

test('a Claude Code that says less is not guessed for', async () => {
  assert.deepEqual(choicesIn(HELP.replace(/ *--effort[\s\S]*?(?= *--env)/, '')).efforts, []);
  assert.deepEqual(choicesIn('Usage: claude'), { models: [], modelsComplete: false, efforts: [] });
  const having = (efforts) => ({ session: { who: 'It', choices: async () => ({ models: [], modelsComplete: false, efforts }) } });
  await assert.rejects(checkChoices(having([]), { effort: 'high' }), /^Error: effort: It takes none$/);
  await assert.rejects(checkChoices(having(null), { effort: 'high' }), /^Error: effort: could not ask It which it takes$/);
  await checkChoices(having([]), { model: 'any' });
});

test('one is started, told what to do, and heard to finish', { skip, timeout: 180_000 }, async () => {
  const r = await ok('director', 'POST', '/sessions', { cwd: work('pal'), provider: 'pal', name: 'pal-dir', model: 'large', prompt: 'hello', ref: 'job-1' });
  t.id = r.id;
  assert.match(t.id, /^pal-/);
  await event('its turn done', (e) => e.kind === 'turn_done' && e.session === t.id && e.detail.answerPreview === 'you said hello');
  assert.deepEqual(told(t.id), ['hello']);
  const { turns } = await ok('director', 'GET', `/sessions/${t.id}/turns?after=0`);
  assert.deepEqual(turns.map(({ at, ...x }) => x), [{ n: 1, prompt: 'hello', answer: 'you said hello', tools: [{ verb: 'ran', what: 'make' }], done: true }]);
  assert.match((await ok('director', 'GET', `/sessions/${t.id}/screen`)).text, /\(large, ready\)/, 'on the model asked for');
  const again = await ok('director', 'POST', '/sessions', { cwd: work('pal'), provider: 'pal', name: 'pal-dir', prompt: 'hello', ref: 'job-1' });
  assert.equal(again.id, t.id, 'the same start asked for twice is one session');
});

test('several lines go in as one message, and what was left in its box is cleared first', { skip, timeout: 180_000 }, async () => {
  tmux('send-keys', '-t', 'pal-dir', '-l', 'half a thought');
  await until('it in the box', () => tmux('capture-pane', '-p', '-t', 'pal-dir').stdout.includes('| half a thought'));
  assert.deepEqual(await ok('director', 'POST', `/sessions/${t.id}/type`, { text: 'one\ntwo' }), { sent: true, queued: false, cleared: 'half a thought' });
  await until('it read', () => told(t.id).length === 2);
  assert.equal(told(t.id)[1], 'one\ntwo');
});

test('its question is an event with its own choices, and holds what is typed until it is answered', { skip, timeout: 180_000 }, async () => {
  await until('idle', async () => await state(t.id) === 'idle');
  await ok('director', 'POST', `/sessions/${t.id}/type`, { text: 'ask first' });
  const w = await event('the question', (e) => e.kind === 'waiting' && e.session === t.id);
  assert.equal(w.detail.title, 'run "make"?');
  assert.deepEqual(w.detail.choices.map((c) => c.label), ['allow it', 'deny it']);
  assert.equal(await state(t.id), 'waiting');
  assert.deepEqual(await ok('director', 'POST', `/sessions/${t.id}/type`, { text: 'afterwards' }), { held: true });
  // Answered from Slack, by the button that names the choice.
  const ts = await threadOf(t.id);
  const alert = await until('the alert', () => slack.posts().find((p) => p.thread_ts === ts && buttons(p).some((b) => /deny it/.test(b.text?.text))));
  const deny = buttons(alert).find((b) => /deny it/.test(b.text.text));
  slack.push('interactive', { type: 'block_actions', user: { id: 'U1' }, channel: { id: 'C1' }, message: { ts: alert.ts, thread_ts: ts }, actions: [{ action_id: deny.action_id, value: deny.value }] });
  await until('denied, then what was held', () => told(t.id, 'pal').includes('denied') && told(t.id).at(-1) === 'afterwards');
  await until('its answer in the thread', () => inThread(ts).includes('you said afterwards'));
});

test('it is stopped by its own key, not another\'s', { skip, timeout: 180_000 }, async () => {
  await until('idle', async () => await state(t.id) === 'idle');
  await ok('director', 'POST', `/sessions/${t.id}/type`, { text: 'slow work' });
  await until('working', async () => await state(t.id) === 'working');
  const ts = await threadOf(t.id);
  slack.message({ channel: 'C1', user: 'U1', text: ';esc', thread_ts: ts });
  await until('stopped', () => said(t.id).at(-1).who === 'stopped');
  await until('idle', async () => await state(t.id) === 'idle');
  // On a question, that key is an answer to it, and the thread says so.
  await ok('director', 'POST', `/sessions/${t.id}/type`, { text: 'ask again' });
  await until('asking', async () => await state(t.id) === 'waiting');
  await ok('director', 'POST', `/sessions/${t.id}/keys`, { keys: ['ctrl-g'] });
  await until('left', () => said(t.id).at(-1).who === 'stopped' && inThread(ts).includes('the director* chose *Ctrl-g*'));
});

test('only what each can do is offered, and the rest is refused', { skip, timeout: 180_000 }, async () => {
  const menuOf = (ts) => buttons(slack.messages.get(ts)).find((e) => e.type === 'static_select').options.map((o) => JSON.parse(o.value).c);
  const first = (await ok('owner', 'GET', '/sessions')).sessions.find((s) => s.tmux === 'first');
  assert.deepEqual(menuOf(await threadOf(first.id)), ['compact', 'model', 'mode', 'context', 'mute', 'clear']);
  assert.deepEqual(menuOf(await threadOf(t.id)), ['mute']);
  assert.equal(buttons(slack.messages.get(await threadOf(t.id)))[1].text.text, 'Ctrl-g');
  const before = told(t.id).length;
  for (const who of ['director', 'owner']) {
    const r = await call(who, 'POST', `/sessions/${t.id}/command`, { name: 'compact' });
    // The director's own session: the owner may still ask it.
    assert.deepEqual([r.status, r.body.error], [409, 'Pal has no compact']);
  }
  assert.equal(told(t.id).length, before, 'nothing typed');
  fs.writeFileSync(path.join(data, 'director.json'), JSON.stringify({ accounts: { a1: { env: path.join(home, 'a1.env'), profile: path.join(home, 'a1') } } }));
  const acct = await call('director', 'POST', '/sessions', { cwd: work('pal'), provider: 'pal', account: 'a1' });
  fs.unlinkSync(path.join(data, 'director.json'));
  assert.deepEqual([acct.status, acct.body.error], [409, 'account a1: Pal can\'t be started on a set-up account']);
});

test('Slack starts either by name, and the other goes on as it was', { skip, timeout: 180_000 }, async () => {
  slack.message({ channel: 'C1', user: 'U1', text: `new ${work('slack-none')} hi` });
  await until('asked which', () => slack.posts().some((p) => /provider: say which - claude-code, pal/.test(p.text)));
  slack.message({ channel: 'C1', user: 'U1', text: `new pal ${work('slack-pal')} from slack` });
  slack.message({ channel: 'C1', user: 'U1', text: `new claude-code ${work('slack-claude')} from slack` });
  const at = (list, name) => list.find((s) => s.tmux === name);
  const list = await until('both up and answered', async () => {
    const { sessions } = await ok('owner', 'GET', '/sessions');
    return at(sessions, 'slack-pal')?.thread && at(sessions, 'slack-claude')?.thread && sessions;
  });
  const p = at(list, 'slack-pal'), c = at(list, 'slack-claude');
  await until('Pal\'s first message', () => told(p.id).includes('from slack'));
  const claudeThread = await threadOf(c.id);
  await until('Claude\'s answer', () => inThread(claudeThread).includes('echo: from slack'));
  await until('each said to have started', () => ['Started Pal in', 'Started Claude in'].every((w) => [...slack.messages.values()].some((m) => text(m).includes(w))));
  const { turns } = await ok('owner', 'GET', `/sessions/${c.id}/turns?after=0`);
  assert.equal(turns[0].answer, 'echo: from slack', 'each transcript read its own way');
});

test('it is told to quit in its own words, and its going is not a crash', { skip, timeout: 180_000 }, async () => {
  await ok('director', 'POST', `/sessions/${t.id}/stop`);
  await event('its exit', (e) => e.kind === 'exited' && e.session === t.id);
  await until('gone', async () => (await call('owner', 'GET', `/sessions/${t.id}`)).status === 404);
  assert.deepEqual(told(t.id).filter((x) => /quit|exit/.test(x)), [], 'a command, not a message');
  const { sessions } = await ok('owner', 'GET', '/sessions');
  assert.deepEqual(sessions.map((s) => s.tmux).sort(), ['first', 'slack-claude', 'slack-pal'], 'and nothing else with it');
});

test('a synced machine that can\'t be told the provider or the effort is not asked: it would start without', { skip, timeout: 180_000 }, async () => {
  // Trackers from before each: they answer the owner, and say here what they are asked.
  const heard = path.join(root, 'heard');
  for (const [name, id, level] of [['old', 'abcdef012345', 2], ['newer', 'abcdef012346', 3], ['recent', 'abcdef012347', 4]]) {
    const file = path.join(root, `${name}.mjs`);
    fs.writeFileSync(file, `import fs from 'node:fs';
const say = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
say({ t: 'hello', v: 1, id: '${id}', name: '${name}', epoch: 'e1', ends: {}, console: ${level} });
setInterval(() => say({ t: 'ping' }), 3000);
process.stdin.on('data', (d) => fs.appendFileSync(${JSON.stringify(heard)}, d)).on('end', () => process.exit(0));
`);
    const add = spawnSync(process.execPath, [path.join(REPO, 'bin', 'cli.js'), 'sync', 'add', `${name}.example`, '--command', `'${process.execPath}' '${file}'`, '--port', String(PORT)], { env, encoding: 'utf8' });
    assert.equal(add.status, 0, add.stdout + add.stderr);
    await until('it connected', async () => (await ok('owner', 'GET', '/machines')).machines.some((m) => m.name === name && m.online));
  }
  const r = await rec('refused: a machine too old for a provider', 'owner', 'POST', '/sessions', { machine: 'old', cwd: '~', provider: 'pal' }, 409);
  assert.equal(r.error, 'old\'s tracker is too old to be told which provider: update it there');
  const e = await rec('refused: a machine too old for an effort', 'owner', 'POST', '/sessions', { machine: 'newer', cwd: '~', provider: 'claude-code', effort: 'high' }, 409);
  assert.equal(e.error, 'newer\'s tracker is too old to be told which effort: update it there');
  const w = await call('owner', 'POST', '/sessions', { machine: 'recent', cwd: '~', provider: 'claude-code', effort: 'high', writes: true });
  assert.deepEqual([w.status, w.body.error], [409, 'recent\'s tracker is too old to be told that it has to write: update it there']);
  assert.ok(fs.existsSync(heard) && !fs.readFileSync(heard, 'utf8').includes('launch'));
});

test('what a dashboard reads is as the fixture says', { skip }, () => {
  holds(path.join(REPO, 'test', 'fixtures', 'providers-api.json'), JSON.parse(JSON.stringify(kept).replaceAll(home, '/home/you').replaceAll(root, '/tmp/tmux')));
});
