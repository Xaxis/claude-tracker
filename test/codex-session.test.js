import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { providerOf } from '../src/providers/index.js';
import { choicesIn, freeing } from '../src/providers/codex-session.js';

const codex = providerOf('codex').session;
const RULE = '─'.repeat(100);
const BOX = (typed) => [RULE, `\x1b[1m› \x1b[0m${typed}`, RULE, '  GPT-6 Sol high · ~/work', '  ← for agents · ? for shortcuts'].join('\n');

// Screens and lines as Codex 0.180.0 drew and wrote them.
const APPROVAL = `› tidy up


◦ Running rm -r build

  1. not a choice, but something it said

  Would you like to run the following command?

  Environment: local

  Reason: May I run this outside the sandbox?

  $ rm -r build


› 1. Yes, proceed (y)
  2. Yes, and don't ask again for commands that start with \`rm -r
     build\` (p)
  3. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel`;
const TRUST = `  Folder access
  ~/work

  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings.

› 1. Trust and continue
  2. Back to Agent Command Center

  enter continue · esc back · ^c quit`;

test('an approval is read as its question, what it is about and its choices', () => {
  assert.deepEqual(codex.options(APPROVAL).map((o) => o.keys), [['1'], ['2'], ['3']]);
  assert.equal(codex.options(APPROVAL)[0].label, 'Yes, proceed (y)');
  assert.deepEqual(codex.dialog(APPROVAL), { title: 'Would you like to run the following command?', body: [
    { text: 'Environment: local', code: false }, { text: 'Reason: May I run this outside the sandbox?', code: false }, { text: 'rm -r build', code: true }] });
  assert.equal(codex.inputBox(APPROVAL), null);
  assert.deepEqual(codex.options(TRUST).map((o) => o.label), ['Trust and continue', 'Back to Agent Command Center']);
  assert.equal(codex.dialog(TRUST).title, 'Folder access');
});

test('its title says when it has stopped to ask', () => {
  for (const t of ['[ ! ] Action Required | tidy up | work', '[ . ] Action Required | work']) assert.equal(codex.titled(t).status, 'waiting');
  for (const t of ['work', '⠼ tidy up | work', 'Action Required | work', '']) assert.equal(codex.titled(t), null);
});

test('its input box: what is typed, not what it suggests', () => {
  assert.deepEqual(codex.inputBox(BOX('\x1b[2mAsk Codex to do anything\x1b[0m')), { text: '' });
  assert.deepEqual(codex.inputBox(BOX('Ask Codex to do anything')), { text: 'Ask Codex to do anything' });
  assert.deepEqual(codex.inputBox(BOX('one\n  two')), { text: 'one\ntwo' });
  // In a small pane it has no rules around it.
  const foot = '\n\n  GPT-6 Sol high · ~/work\n                          ⚠ 2 warnings · f2 to view';
  assert.deepEqual(codex.inputBox(`› an old message\n\n• an answer\n\n› one\n\n  two${foot}`), { text: 'one\n\ntwo' });
  assert.deepEqual(codex.inputBox(`› an old message\n\n• an answer\n\n\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m${foot}`), { text: '' });
  assert.equal(codex.inputBox('› an old message\n\n• an answer'), null);
  assert.deepEqual(codex.options(BOX('1. a list\n  2. of two')), []);
});

const line = (type, payload) => ({ timestamp: '2026-12-29T22:09:13.000Z', type, payload });
const item = (turn_id, it) => line('event_msg', { type: 'item_completed', turn_id, item: { id: `${it.type}-1`, ...it } });
const user = (turn, text) => item(turn, { type: 'UserMessage', content: [{ type: 'text', text }] });
const answer = (turn, text) => item(turn, { type: 'AgentMessage', content: [{ type: 'Text', text }] });

test('a rollout reads as the conversation, without what no person typed', () => {
  const state = {};
  const all = [
    line('turn_context', { turn_id: 'a', cwd: '/w' }),
    line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>' }] }),
    user('a', 'tidy up'),
    item('a', { type: 'CommandExecution', command: ['/bin/bash', '-lc', 'make clean'] }),
    item('a', { type: 'FileChange', changes: { '/w/a.js': {}, '/other/b.js': {} } }),
    user('a', 'and the docs'),
    answer('a', 'done'),
    user('b', 'more'),
    line('event_msg', { type: 'turn_aborted', turn_id: 'b', reason: 'interrupted' }),
    user('c', 'again'),
    line('event_msg', { type: 'task_complete', turn_id: 'c', last_agent_message: null, error: { message: 'You have hit your usage limit.', codex_error_info: 'usage_limit_exceeded' } }),
  ].flatMap((e) => codex.read(e, state));
  assert.deepEqual(all.map((i) => [i.kind, i.text]), [['prompt', 'tidy up'], ['midturn', 'and the docs'], ['text', 'done'], ['prompt', 'more'],
    ['note', 'interrupted'], ['prompt', 'again'], ['text', 'You have hit your usage limit.']]);
  assert.deepEqual(all[2].tools.map((t) => [t.verb, t.what]), [['ran', 'make clean'], ['edited', 'a.js, /other/b.js']]);
  assert.deepEqual(all.at(-1).failure, { kind: 'rate_limit', limit: true });
  assert.ok(codex.limited(all.at(-1).failure) && !codex.limited({ kind: 'rate_limit' }), 'a used-up account, not a call refused in passing');
  assert.equal(state.title, 'tidy up');
  const refused = codex.read(line('event_msg', { type: 'task_complete', turn_id: 'd', error: { message: 'no', codex_error_info: { http_connection_failed: { http_status_code: 401 } } } }), {});
  assert.deepEqual(refused[0].failure, { kind: 'authentication_failed' });
});

test('the lines that make a turn are told from their first bytes', () => {
  const wants = (e, all) => { const b = Buffer.from(JSON.stringify(e)); return codex.turnLine(b, 0, b.length, all); };
  assert.ok(wants(user('a', 'x'.repeat(5000))));
  assert.ok(!wants(answer('a', 'x')) && wants(answer('a', 'x'), true));
  assert.ok(!wants(line('response_item', { type: 'message', role: 'user', content: [{ text: 'x' }] }), true));
});

test('what a start may be given is what its own menu lists; an effort alone is one every model takes', () => {
  const m = (slug, visibility, ...efforts) => ({ slug, display_name: slug.toUpperCase(), visibility, supported_reasoning_levels: efforts.map((effort) => ({ effort })) });
  assert.deepEqual(choicesIn(JSON.stringify({ models: [m('a', 'list', 'low', 'high', 'max'), m('b', 'list', 'low', 'high'), m('c', 'hide', 'low')] })), {
    models: [{ id: 'a', label: 'A', efforts: ['low', 'high', 'max'] }, { id: 'b', label: 'B', efforts: ['low', 'high'] }], modelsComplete: true, efforts: ['low', 'high'] });
});

test('one started here reads: it is never started free of its sandbox', () => {
  const typed = codex.start({ model: 'gpt-6-luna', effort: 'high' });
  assert.match(typed, /^codex --no-daemon -s read-only -a never -m gpt-6-luna .*-c model_reasoning_effort=high$/);
  assert.throws(() => codex.start({ skipPermissions: true }), /only in its sandbox/);
});

test('nor where a saved rule would let a command out of it', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-rules-')), was = process.env.CODEX_HOME;
  t.after(() => { if (was == null) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = was; fs.rmSync(root, { recursive: true }); });
  process.env.CODEX_HOME = path.join(root, 'home');
  const dir = path.join(root, 'repo', 'sub'), mine = path.join(root, 'home', 'rules', 'default.rules'), its = path.join(root, 'repo', '.codex', 'rules', 'r.rules');
  for (const d of [dir, path.dirname(mine), path.dirname(its)]) fs.mkdirSync(d, { recursive: true });
  const ruled = (file, text) => { fs.writeFileSync(file, text); return freeing(dir); };
  assert.deepEqual(freeing(dir), []);
  assert.deepEqual(ruled(mine, '# prefix_rule(pattern=["ls"])\nprefix_rule(pattern=["rm"], decision="forbidden")\n'), []);
  assert.deepEqual(ruled(mine, 'prefix_rule(pattern=["touch"], decision="allow")\n'), [mine]);
  assert.throws(() => codex.start({ dir }), /let commands out of its sandbox/);
  assert.deepEqual(ruled(mine, 'prefix_rule(pattern=["touch"])\n'), [mine], 'one that names no decision allows');
  fs.unlinkSync(mine);
  assert.deepEqual(ruled(its, 'prefix_rule(pattern=["touch"], decision="allow")\n'), [its], 'the project\'s own too');
});
