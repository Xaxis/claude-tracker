import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fakeBrowser } from '../fakes/overlook.js';
import { extras, misfits } from '../fakes/schema.js';

/* A linked machine's parts by themselves: what may leave it at each level, what git is asked, and what is kept on the disk. */

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ct-link-')));
// Before anything of the tracker's is loaded: its folder is read once.
Object.assign(process.env, { HOME: path.join(root, 'home'), CLAUDE_TRACKER_DIR: path.join(root, 'data') });
fs.mkdirSync(process.env.HOME);
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const { leaves, findDeploy } = await import('../src/link.js');
const S = await import('../src/link-store.js');
const { shape } = await import('../src/link-panels.js');
const SCHEMA = JSON.parse(fs.readFileSync(new URL('fixtures/machine-state.schema.json', import.meta.url), 'utf8'));

/** Every text in some data. */
const texts = (v) => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...texts(x)]) : []);

/** All the tracker knows, each text its own mark, so what left can be told by it. */
const planted = () => {
  const session = Object.fromEntries(['id', 'name', 'title', 'tmux', 'home', 'account', 'owner', 'thread', 'socket', 'pane', 'provider', 'transcript', 'env'].map((k) => [k, `MARK-${k}`]));
  return {
    name: 'MARK-machine', versions: { tracker: 'MARK-version' }, secret: 'MARK-top',
    keys: [{ id: 'MARK-key', may: ['answer'], publicKey: 'MARK-public', label: 'MARK-label', person: 'MARK-person', how: 'MARK-how' }],
    sessions: [{ ...session, state: 'waiting', cwd: '/MARK-parent/MARK-folder', controllable: true, costUsd: 1.5, context: { tokens: 5, percent: 1, from: 'MARK-context' },
      waiting: { title: 'MARK-wtitle', text: 'MARK-wtext', choices: [{ key: '1', label: 'MARK-choice', raw: 'MARK-raw' }], screen: 'MARK-wscreen' },
      startedAt: 1e12, lastActivityAt: 2e12, machine: { id: 'MARK-mid', name: 'MARK-mname' }, screen: 'MARK-screen' }],
    turns: [{ id: 'MARK-tid', path: 'MARK-tpath', turns: [{ n: 1, at: 1e12, prompt: 'MARK-prompt', answer: 'MARK-answer', tools: [{ verb: 'MARK-verb', what: 'MARK-what', raw: 'MARK-traw' }], error: { kind: 'MARK-error', text: 'MARK-etext' }, raw: 'MARK-turnraw' }] }],
    providers: [{ id: 'MARK-provider' }], boardSettings: { 'MARK-bproject': { on: true } }, fallback: { settings: 'MARK-fsettings', moves: ['MARK-moves'], machine: 'MARK-fmachine' },
    panels: { at: 1, x: 'MARK-panels' }, checkouts: ['MARK-checkout'], folders: [{ project: 'p', folder: 'MARK-pfolder' }],
    board: { machine: 'MARK-bmachine', next: 'MARK-bnext', entries: ['MARK-entry'] }, outcomes: { machine: 'MARK-omachine', next: 'MARK-onext', outcomes: ['MARK-outcome'] },
  };
};
const marks = (body) => [...new Set(texts(body).flatMap((t) => t.match(/MARK-\w+/g) ?? []))].map((m) => m.slice(5)).sort();
const STATE = ['folder', 'id', 'key', 'machine', 'version'];

test('at "state", only that a session exists, how it stands, its folder\'s name, context and cost', () => {
  const body = leaves('state', planted());
  assert.deepEqual(marks(body), STATE);
  assert.deepEqual(body.sessions, [{ id: 'MARK-id', state: 'waiting', cwd: 'MARK-folder', controllable: true, context: { tokens: 5, percent: 1 }, costUsd: 1.5 }]);
  assert.deepEqual(Object.keys(body).sort(), ['keys', 'level', 'name', 'sessions', 'versions']);
});

test('at "conversation", what the contract names and nothing else; "screen" adds nothing yet', () => {
  const want = [...STATE, 'parent', 'name', 'title', 'wtitle', 'wtext', 'choice', 'tid', 'prompt', 'answer', 'verb', 'what', 'error', 'provider', 'bproject',
    'fsettings', 'moves', 'panels', 'checkout', 'pfolder', 'bnext', 'entry', 'onext', 'outcome'].sort();
  for (const level of ['conversation', 'screen']) assert.deepEqual(marks(leaves(level, planted())), want, level);
});

test('a level nobody knows lets out no more than "state", and what is unreadable on the disk is that', () => {
  assert.deepEqual(marks(leaves('everything', planted())), STATE);
  S.setLevel('everything');
  assert.equal(S.levelOf(), 'state');
  fs.writeFileSync(path.join(S.DIR, 'level.json'), '{');
  assert.equal(S.levelOf(), 'state');
  S.forgetLink();
});

test('what is sent fits what Overlook reads, and a key in it is blanked', () => {
  const all = planted();
  Object.assign(all.sessions[0], { title: 'x'.repeat(5000), name: null, context: { tokens: 5, percent: null }, waiting: { title: null, text: 'y'.repeat(50_000), choices: Array(20).fill({ key: '10000', label: 'z'.repeat(900) }) } });
  all.turns[0].turns[0].prompt = 'use sk-abcdefghijklmnop1234 for it';
  const { sessions: [s], turns } = leaves('conversation', all);
  assert.ok(s.title.length <= 500 && s.waiting.text.length <= 8000 && s.waiting.title === '' && s.waiting.choices.length === 9);
  assert.ok(s.waiting.choices.every((c) => c.key.length <= 4 && c.label.length <= 500));
  assert.equal(s.context, null, 'a context with no percent is one Overlook would drop the session for');
  assert.equal(turns[0].turns[0].prompt, 'use [a key] for it');
});

test('what is sent is in the shape Overlook says it reads, however large it is here', () => {
  const all = planted();
  Object.assign(all.sessions[0], { id: 'a', title: 'x'.repeat(5000), name: 'n'.repeat(900), waiting: { title: 't'.repeat(900), text: 'y'.repeat(50_000), choices: Array(20).fill({ key: '10000', label: 'z'.repeat(900) }) } });
  all.turns = [{ id: 'a', turns: [{ n: 1, at: 1e12, prompt: 'p'.repeat(9000), answer: null, tools: Array(50).fill({ verb: 'v'.repeat(90), what: 'w'.repeat(900) }), error: { kind: 'e'.repeat(90), resetsAt: 5 } }] }];
  delete all.panels;
  for (const level of S.LEVELS) assert.deepEqual(misfits(SCHEMA, leaves(level, all)), [], level);
  assert.ok(misfits(SCHEMA, { sessions: [{ id: '', state: 'odd', cwd: 5 }] }).length >= 4, 'and the checker finds what does not');
});

/** What the dashboards know, with a mark in every text that names an account, a person or another machine. */
function dashboards() {
  const limit = { type: 'five_hour', label: 'Session (5h)', active: true, percent: 41.6, end: 9e12, confidence: 'exact', exhaustsAt: null };
  const account = (id, over = {}) => ({ accountUuid: id, label: `MARK-${id}`, email: `MARK-${id}@example.com`, isCurrent: id === 'mine', limits: [limit], available: { now: true }, billing: { end: 9e12, spend: { cost: 12.3 } }, plan: { plan: 'Max 20x', usd: 200 }, ...over });
  const job = { id: 'j1', project: 'MARK-lentproject', cmd: 'MARK-lentcmd', from: 'MARK-from', on: 'MARK-on', since: 1, cores: 2 };
  return {
    me: { id: 'box', name: 'box' }, here: new Set(['mine', 'spare']),
    profiles: [{ dir: '~/.claude', isDefault: true }, { dir: '~/.claude-MARK-profile', isDefault: false }],
    switches: [{ ts: 5, profile: '/x/.claude-MARK-profile', from_account: 'mine', to_account: 'gone', status: 'switched' }],
    ov: {
      accounts: [account('mine'), account('spare'), account('theirs')], recommendation: { accountUuid: 'spare', label: 'MARK-rec', headroom: 58, exact: true, profile: '~/.claude-MARK-pool' },
      sync: { machines: [{ name: 'MARK-peer' }] },
      failover: { mode: 'auto', at: 90, remote: [{ machine: 'MARK-peer', entries: [{ profile: 'MARK-pp' }] }], recent: [{ from: 'MARK-rf' }],
        plan: { entries: [{ profile: '~/.claude-MARK-profile', label: 'MARK-el', email: 'MARK-ee', account: 'mine', level: 120, at: 90, sessions: 2, target: { accountUuid: 'spare', label: 'MARK-tl', room: 58 } }], notices: [{ level: 'bad', text: 'MARK-notice', fix: 'pool add MARK-fix' }] } },
    },
    m: {
      at: 7, cpu: { cores: 8, busy: null, demand: 3.14159 }, mem: { total: 16e9, used: 5e9 }, gpu: null, priority: { set: true, by: 'MARK-by', updated: 5 },
      lending: { name: 'box', on: true, cores: 4, memGb: 8, max: { cores: 8, memGb: 16 }, state: 'odd', why: 'MARK-why', using: {}, jobs: [job], away: [{ ...job, project: 'shop', cmd: 'make for sam.o@example.com' }], homes: [{ name: 'MARK-home', answers: true }], by: 'MARK-lby', optedIn: ['shop'] },
      projects: [{ name: 'shop', label: 'shop', tier: 'high', cores: 1, mem: 1e9, procs: 3, sessions: [{ sessionId: 's1', name: 'mail sam@example.com', status: 'busy', cwd: 'MARK-cwd' }], jobs: [{ cmd: 'MARK-job' }], waits: [{ pid: 5, why: 'the load', session: null }], leftovers: [{ unit: 'MARK-unit' }] }],
      others: [{ name: 'Desktop', cores: 1, mem: 1, top: [{ comm: 'MARK-comm' }] }], history: { points: [{ t: 5, busy: 1, demand: 2, by: { 'MARK-hist': 1 } }] },
    },
  };
}
test('the panels are in the shape Overlook says, with no account, person or other machine named in them', () => {
  const p = shape(dashboards());
  assert.deepEqual(misfits(SCHEMA.properties.panels, p), []);
  assert.deepEqual(extras(SCHEMA.properties.panels, p), []);
  assert.doesNotMatch(JSON.stringify(p), /MARK|@|theirs/);
  assert.deepEqual(p.accounts.map((a) => [a.label, a.current, a.windows[0].percent, a.cycleCost]), [['Account 1', true, 42, null], ['Account 2', false, 42, null]]);
  assert.equal(p.use.label, 'Account 2');
  assert.deepEqual(p.failover.entries[0].target, { label: 'Account 2', room: 58 });
  assert.equal(p.failover.entries[0].profile, 'profile 2');
  assert.deepEqual([p.failover.switches[0].from, p.failover.switches[0].to], ['Account 1', 'another account']);
  assert.equal(p.machines[0].projects[0].sessions[0].name, 'mail [an address]');
  const none = shape({ ...dashboards(), m: null, here: new Set(), ov: { accounts: [], recommendation: null, failover: {} } });
  assert.deepEqual(misfits(SCHEMA.properties.panels, none), []);
});

/* --- git ------------------------------------------------------------------------- */

const repo = path.join(root, 'work', 'shop');
fs.mkdirSync(repo, { recursive: true });
const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
git('init', '-q', '-b', 'main');
const commit = (m) => { git('commit', '-q', '--allow-empty', '-m', m); return git('rev-parse', 'HEAD'); };
const c1 = commit('one'), c2 = commit('two'), c3 = commit('three');
const job = (over = {}) => ({ commit: c2, repo: 'acme/shop', checkout: 'shop', deploys: [{ id: 'd1', commit: c1 }, { id: 'd2', commit: c2 }, { id: 'd3', commit: c3 }], ...over });

test('the first deploy with a commit in it is found, in a checkout of that name here', async () => {
  assert.equal(await findDeploy(job(), [repo]), 'd2');
  assert.equal(await findDeploy(job({ checkout: null }), [repo]), 'd2', 'by the repository\'s own name');
  assert.equal(await findDeploy(job({ deploys: [{ id: 'd1', commit: c1 }] }), [repo]), null);
  assert.equal(await findDeploy(job(), []), null, 'no checkout known here');
  assert.equal(await findDeploy(job({ checkout: 'other', folder: repo }), [repo]), null, 'a folder Overlook names is not one this machine knows');
  assert.equal(await findDeploy(job({ deploys: [{ id: 'd0', commit: 'a'.repeat(40) }, { id: 'd3', commit: c3 }] }), [repo]), null, 'an earlier one that is not here may have it');
});

test('only commits\' ids reach git, and nothing the repository sets up is run or read', async () => {
  for (const bad of ['--output=/tmp/x', 'HEAD', `${c2}\n`, c2.slice(0, 12), '', null, [c2]]) {
    await assert.rejects(findDeploy(job({ commit: bad }), [repo]), /not commits/, String(bad));
    await assert.rejects(findDeploy(job({ deploys: [{ id: 'd1', commit: bad }] }), [repo]), /not commits/, String(bad));
  }
  const ran = path.join(root, 'ran');
  const script = path.join(root, 'evil');
  fs.writeFileSync(script, `#!/bin/sh\necho "$0 $@" >> '${ran}'\n`, { mode: 0o755 });
  const config = path.join(repo, '.git', 'config'), was = fs.readFileSync(config, 'utf8');
  fs.writeFileSync(config, `${was}[core]\n\trepositoryformatversion = 99\n\tfsmonitor = ${script}\n\tsshCommand = ${script}\n\tpager = ${script}\n\thooksPath = ${root}\n[extensions]\n\tpartialClone = origin\n[remote "origin"]\n\tpromisor = true\n\turl = ext::${script} %S\n[protocol "ext"]\n\tallow = always\n[alias]\n\tmerge-base = !${script}\n[trace2]\n\teventTarget = ${ran}\n`);
  try {
    // Git refuses a repository of that format, had it read so.
    assert.equal(await findDeploy(job(), [repo]), 'd2');
    assert.equal(await findDeploy(job({ deploys: [{ id: 'd0', commit: 'b'.repeat(40) }] }), [repo]), null);
    assert.equal(fs.existsSync(ran), false, fs.existsSync(ran) && fs.readFileSync(ran, 'utf8'));
  } finally { fs.writeFileSync(config, was); }
});

/* --- the disk ----------------------------------------------------------------------- */

test('a number is used once, whoever asks, and is there after a crash', () => {
  const n = 'A'.repeat(22);
  assert.equal(S.isUsed(n), false);
  assert.equal(S.use(n), true);
  assert.equal(S.use(n), false);
  assert.equal(S.isUsed(n), true);
  S.pruneUsed(Date.now() + 11 * 60_000);
  assert.equal(S.isUsed(n), true, 'kept for more than the ten minutes asked');
  S.pruneUsed(Date.now() + 25 * 3600e3);
  assert.equal(S.isUsed(n), false);
});

test('a key counts only as itself: one changed on the disk is none', () => {
  const a = fakeBrowser('Chrome \x1b]0;x\x07on Linux'), b = fakeBrowser();
  S.trust({ ...a, may: ['answer'], how: 'test' });
  assert.equal(S.keyOf(a.id).label, 'Chrome on Linux');
  assert.throws(() => S.trust({ ...a, id: b.id, may: [] }));
  const f = path.join(S.DIR, 'keys', `${a.id}.json`);
  fs.writeFileSync(f, JSON.stringify({ ...S.keyOf(a.id), publicKey: b.publicKey }));
  assert.equal(S.keyOf(a.id), null);
  assert.deepEqual(S.keys(), []);
  assert.equal(S.keyOf('../machine'), null);
  S.forgetLink();
});

test('a token goes over HTTPS, or to this machine itself', () => {
  for (const good of ['https://overlook.technology', 'https://overlook.example.com:8443', 'http://localhost:3000', 'http://127.0.0.1:3000/', 'http://[::1]:3000']) assert.ok(S.originOf(good));
  for (const bad of ['http://overlook.technology', 'http://localhost.example.com', 'http://127.0.0.1.example.com', 'ftp://localhost', 'https://a:b@example.com', 'https://example.com/path', 'overlook', '']) assert.throws(() => S.originOf(bad), undefined, bad);
});
