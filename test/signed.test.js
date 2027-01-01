import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { canonical, checkLink, judge, keyIdOf, letters, signedBy } from '../src/signed.js';

/* What Overlook and this tracker agree on, from the file both are held to; and what the file has no example of. */

const F = JSON.parse(fs.readFileSync(new URL('fixtures/machine-api.json', import.meta.url), 'utf8'));
const M = F.machine;
const machine = (over = {}) => ({
  id: M.id, workspace: M.workspace, key: (id) => M.trusted.find((k) => k.id === id), used: (n) => M.used.includes(n), sessions: new Set(M.sessions), ...over,
});

for (const c of F.commands) test(`vector: ${c.name}`, () => assert.equal(judge(machine(), c, M.now).no ?? null, c.says));

test('the vectors are all there, and refuse for every reason the contract has', () => {
  assert.equal(F.commands.length, 33);
  assert.deepEqual([...new Set(F.commands.map((c) => c.says).filter(Boolean))].sort(),
    ['bad_signature', 'expired', 'malformed', 'not_allowed', 'replayed', 'too_far_ahead', 'unknown_key', 'unknown_session', 'wrong_machine', 'wrong_workspace']);
});

test('canonical JSON is written as in the examples, and nothing JSON cannot hold is', () => {
  for (const { value, text } of F.canonical) assert.equal(canonical(value), text);
  for (const v of [NaN, Infinity, undefined, { a: undefined }, '\ud800', { '\udc00': 1 }]) assert.throws(() => canonical(v));
});

test('a key is known by its id, and shown as its first 60 bits', () => {
  for (const k of Object.values(F.keys)) assert.equal(keyIdOf(k.publicKey), k.id);
  assert.equal(keyIdOf('AAAA'), null);
  // Worked out the long way, from the bits themselves.
  const { id } = F.keys.owner;
  const bits = [...Buffer.from(id, 'base64url')].map((b) => b.toString(2).padStart(8, '0')).join('');
  const want = Array.from({ length: 12 }, (_, i) => '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[parseInt(bits.slice(i * 5, i * 5 + 5), 2)]).join('');
  assert.equal(letters(id).replaceAll('-', ''), want);
  assert.match(letters(id), /^.{4}-.{4}-.{4}$/);
});

const asked = { machine: F.link.machine, line: F.link.key, code: F.link.code, claim: F.link.claim, machineKey: F.link.machineKey };

test('a link counts only as the browser in the line signed it', () => {
  const said = { key: { publicKey: F.keys.owner.publicKey }, signed: F.link.signed, signature: F.link.signature, workspace: { id: F.link.workspace } };
  assert.equal(crypto.createHash('sha256').update(F.link.secret).digest('hex'), F.link.claim);
  assert.equal(checkLink(said, asked), true);
  assert.equal(checkLink(F.calls.claimed.answer, asked), true);
  for (const field of Object.keys(asked)) assert.equal(checkLink(said, { ...asked, [field]: `${asked[field]}x` }), false, field);
  assert.equal(checkLink({ ...said, workspace: { id: 'another' } }, asked), false, 'workspace');
  assert.equal(checkLink({ ...said, workspace: null }, asked), false);
  assert.equal(checkLink({ ...said, key: { publicKey: F.keys.stranger.publicKey } }, asked), false, 'another key');
  assert.equal(checkLink({ ...said, key: null }, asked), false);
  assert.equal(checkLink({ ...said, signature: F.commands[0].signature }, asked), false, 'another signature');
});

/** A command as the owner's browser, or another, would sign it. */
let n = 0;
function signed(over = {}, by = F.keys.owner) {
  const id = `00000000-0000-4000-9000-${String(++n).padStart(12, '0')}`;
  const text = canonical({ type: 'overlook.command', v: 1, id, machine: M.id, workspace: M.workspace, key: by.id, session: null, action: 'ping', args: {}, nonce: crypto.randomBytes(16).toString('base64url'), expiresAt: M.now + 120_000, ...over });
  return { id, signed: text, signature: crypto.sign('sha256', Buffer.from(text), { key: crypto.createPrivateKey({ format: 'jwk', key: by.privateKey }), dsaEncoding: 'ieee-p1363' }).toString('base64url') };
}
const says = (over, by) => judge(machine(), signed(over, by), M.now).no ?? null;

test('arguments are only those of the action, each of its kind', () => {
  const session = M.sessions[0];
  const good = {
    type: { text: 'x' }, keys: { keys: ['enter'] }, choice: { choice: 1 }, command: { name: 'compact' }, input: { seq: [{ text: 'x' }] }, stop: {},
    start: { cwd: 'shop' }, answer_start: { pane: '%3', choice: 1 }, board: { project: 'shop', on: true }, fallback: { mode: 'off' }, fallback_move: { id: 'abcdef012345', move: true },
  };
  for (const [action, args] of Object.entries(good)) {
    const on = ['type', 'keys', 'choice', 'command', 'input', 'stop'].includes(action) ? session : null;
    assert.equal(says({ action, args, session: on }), null, action);
    assert.equal(says({ action, args: { ...args, machine: 'another' }, session: on }), 'malformed', `${action}, with one too many`);
    assert.equal(says({ action, args, session: on ? null : session }), 'malformed', `${action}, on the wrong thing`);
    const [first] = Object.keys(args);
    if (first) assert.equal(says({ action, args: { ...args, [first]: {} }, session: on }), 'malformed', `${action}, ${first} of another kind`);
    if (first) assert.equal(says({ action, args: Object.fromEntries(Object.entries(args).slice(1)), session: on }), 'malformed', `${action}, without ${first}`);
  }
  assert.equal(says({ action: 'fallback', args: { mode: null, project: 'shop' } }), null, 'null takes a project\'s own away');
  assert.equal(says({ action: 'answer_start', args: { pane: 'laptop/%3', choice: 1 } }), 'malformed', 'a start on another machine');
  assert.equal(says({ nonce: ['A'.repeat(22)] }), 'malformed', 'a list of one is no text');
  for (const action of ['toString', '__proto__', 'constructor', 7]) assert.equal(says({ action }), 'not_allowed', String(action));
});

test('only a command of this version is one, with an end that is a number', () => {
  for (const over of [{ type: 'overlook.link' }, { v: 2 }, { v: '1' }, { expiresAt: String(M.now + 1000) }, { expiresAt: null }, { expiresAt: M.now + 0.5 }, { expiresAt: [M.now] }]) {
    assert.equal(says(over), 'malformed', JSON.stringify(over));
  }
});

test('a key is let in only by its own id, with no more than its approver has', () => {
  const k = F.keys.stranger;
  const args = { key: k.id, publicKey: k.publicKey, label: 'Safari on iOS', person: 'pat@example.com', may: ['answer', 'run'] };
  assert.equal(says({ action: 'key.approve', args }), null);
  assert.equal(says({ action: 'key.approve', args: { ...args, publicKey: F.keys.helper.publicKey } }), 'malformed', 'another\'s key under its id');
  assert.equal(says({ action: 'key.approve', args: { ...args, may: ['everything'] } }), 'malformed');
  for (const field of ['label', 'person']) assert.equal(says({ action: 'key.approve', args: { ...args, [field]: null } }), 'malformed');
  assert.equal(says({ action: 'key.approve', args: { ...args, may: ['run', 'run'] } }), 'malformed');
  const held = { id: F.keys.helper.id, publicKey: F.keys.helper.publicKey, may: ['approve', 'answer'] };
  const by = machine({ key: () => held });
  assert.equal(judge(by, signed({ action: 'key.approve', args }, F.keys.helper), M.now).no, 'not_allowed', 'run is not its to give');
  assert.equal(judge(by, signed({ action: 'key.approve', args: { ...args, may: ['answer'] } }, F.keys.helper), M.now).no, undefined);
});

test('what is no signature is none, and nothing throws on rubbish', () => {
  const [c] = F.commands;
  for (const signature of ['', null, {}, 'A'.repeat(86), `${c.signature}A`]) assert.equal(judge(machine(), { ...c, signature }, M.now).no, 'bad_signature');
  assert.equal(signedBy(`B${'A'.repeat(86)}`, c.signed, c.signature), false, 'a point off the curve');
  const deep = `{"a":${'['.repeat(50_000)}${']'.repeat(50_000)}}`;
  for (const s of [undefined, null, 7, '', 'null', '[]', '"x"', deep, `{"a":"${'x'.repeat(120_000)}"}`]) assert.equal(judge(machine(), { id: c.id, signed: s, signature: c.signature }, M.now).no, 'malformed');
});
