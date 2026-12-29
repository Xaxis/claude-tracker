import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A scratch database before anything imports it.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-tracker-turns-'));
process.env.CLAUDE_TRACKER_DIR = TMP;
const { db, closeDb } = await import('../src/db.js');
const { startTurns, scan } = await import('../src/turns.js');
const { default: { session: agent }, wanted } = await import('../src/providers/claude.js');
process.on('exit', () => { try { closeDb(); fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ } });

let at = Date.parse('2026-12-19T10:00:00Z');
const ts = () => new Date((at += 1000)).toISOString();
const sid = 'sess-1';
// Entries as Claude Code writes them now: its own records lead with their type, the rest with parentUuid.
const human = (text) => ({ parentUuid: null, isSidechain: false, promptId: 'p', type: 'user', message: { role: 'user', content: text }, uuid: `u${at}`, timestamp: ts(), origin: { kind: 'human' }, cwd: '/w', sessionId: sid });
const injected = (text) => ({ parentUuid: null, isSidechain: false, promptId: 'p', type: 'user', message: { role: 'user', content: text }, uuid: `u${at}`, timestamp: ts(), origin: { kind: 'task-notification' }, sessionId: sid });
const command = (name) => human(`<command-name>${name}</command-name>`);
const said = (text) => ({ parentUuid: 'x', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text }] }, type: 'assistant', uuid: `a${at}`, timestamp: ts(), sessionId: sid });
const ran = (command) => ({ parentUuid: 'x', isSidechain: false, message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command } }] }, type: 'assistant', uuid: `a${at}`, timestamp: ts(), sessionId: sid });
const result = (text) => ({ parentUuid: 'x', isSidechain: false, promptId: 'p', type: 'user', message: { role: 'user', content: [{ tool_use_id: 't', type: 'tool_result', content: text }] }, uuid: `r${at}`, timestamp: ts(), sessionId: sid });
const interrupted = () => human('[Request interrupted by user]');
// What makes a long transcript long, none of it part of a turn.
const records = (kb) => ({ type: 'data-flow-records', v: 1, sessionId: sid, records: [{ type: 'user', message: { role: 'user', content: 'x'.repeat(kb * 1024) } }] });
const reminder = (kb) => ({ parentUuid: 'x', isSidechain: false, attachment: { type: 'task_reminder', content: [{ type: 'user', message: { content: 'y'.repeat(kb * 1024) } }] }, type: 'attachment', uuid: `t${at}`, timestamp: ts(), sessionId: sid });

let fileN = 0;
const newFile = () => path.join(TMP, `t${++fileN}.jsonl`);
const append = (file, ...entries) => fs.appendFileSync(file, entries.map((e) => `${JSON.stringify(e)}\n`).join(''));
/** Rewrite bytes in place: same size, same file, so only a reader that reads them again sees it. */
function overwrite(file, from, to) {
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(from.length, to.length);
  assert.ok(text.includes(from));
  fs.writeFileSync(`${file}.tmp`, text.replace(from, to));
  const fd = fs.openSync(file, 'r+');
  fs.writeSync(fd, fs.readFileSync(`${file}.tmp`), 0, fs.statSync(file).size, 0);
  fs.closeSync(fd);
  fs.unlinkSync(`${file}.tmp`);
}

test('only lines a turn is made of are let through to be parsed', () => {
  const line = (e) => Buffer.from(`${JSON.stringify(e)}\n`);
  const check = (e, all) => { const b = line(e); return wanted(b, 0, b.length - 1, all); };
  assert.equal(check(human('hi'), false), true);
  assert.equal(check(command('/clear'), false), true, 'a command is read, and read as no turn');
  assert.equal(check(result('out'), false), false, 'tool results never');
  assert.equal(check(result('out'), true), false);
  assert.equal(check(said('done'), false), false, 'what Claude said only when reading a turn');
  assert.equal(check(said('done'), true), true);
  assert.equal(check(records(1), true), false, 'its own records, whatever they hold');
  assert.equal(check(reminder(1), true), false, 'attachments, whatever they hold');
  assert.equal(check({ type: 'user', message: { role: 'user', content: 'hi' }, origin: { kind: 'human' } }, false), true, 'a user entry that leads with its type');
  // Another writer's order of keys: settled from the whole line, as before.
  assert.equal(check({ uuid: 'u', message: { role: 'user', content: 'hi' }, type: 'user', origin: { kind: 'human' } }, false), true);
  assert.equal(check({ uuid: 'u', message: { role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'tool_result', content: 'x' }] }, type: 'user' }, false), false);
});

test('turns start at what a person typed, and each says what was asked, done and said', async () => {
  const file = newFile();
  append(file, records(4), human('first'), reminder(4), ran('ls'), result('a\nb'), said('two files'),
    injected('<task-notification>done</task-notification>'), said('noted'),
    command('/compact'), human('second'), ran('make'), interrupted(),
    human('third'), said('on it'), ran('make test'));
  const turns = startTurns();
  const t = await turns.index('one', file, agent);
  assert.equal(t.starts.length, 3, 'a command and a notification start no turn');
  const [a, b, c] = await turns.read(t, 0, 10);
  assert.deepEqual({ ...a, at: null }, { n: 1, at: null, prompt: 'first', answer: 'noted', tools: [{ verb: 'ran', what: 'ls' }] });
  assert.equal(b.prompt, 'second');
  assert.equal(b.interrupted, true);
  assert.deepEqual(b.tools, [{ verb: 'ran', what: 'make' }]);
  assert.deepEqual({ prompt: c.prompt, answer: c.answer, tools: c.tools }, { prompt: 'third', answer: 'on it', tools: [{ verb: 'ran', what: 'make test' }] },
    'a tool called since it last wrote counts');
  assert.deepEqual((await turns.read(t, 1, 1)).map((x) => x.n), [2]);
  assert.deepEqual(await turns.read(t, 3, 5), []);
});

test('a turn is read once: what it gains is added to what was read of it before', async () => {
  const file = newFile();
  append(file, human('go'), said('AAAA'));
  const turns = startTurns();
  let t = await turns.index('two', file, agent);
  assert.equal((await turns.read(t, 0, 1))[0].answer, 'AAAA');
  // The bytes already read changed under it: a reader that went back over them would see BBBB.
  overwrite(file, 'AAAA', 'BBBB');
  append(file, ran('deploy'));
  t = await turns.index('two', file, agent);
  const [turn] = await turns.read(t, 0, 1);
  assert.equal(turn.answer, 'AAAA');
  assert.deepEqual(turn.tools, [{ verb: 'ran', what: 'deploy' }]);
  // A new turn closes it: the rest of it is added, and it is kept as it ended.
  append(file, said('CCCC'), human('next'), said('ok'));
  t = await turns.index('two', file, agent);
  const [first, second] = await turns.read(t, 0, 2);
  assert.deepEqual({ answer: first.answer, tools: first.tools }, { answer: 'CCCC', tools: [{ verb: 'ran', what: 'deploy' }] });
  assert.equal(second.answer, 'ok');
  overwrite(file, 'CCCC', 'DDDD');
  assert.equal((await turns.read(t, 0, 1))[0].answer, 'CCCC', 'a finished turn is not read again');
});

test('where turns start outlives a restart, so a transcript is not read again from its start', async () => {
  const file = newFile();
  append(file, human('one'), said('a'), human('two'), said('b'));
  const t1 = await startTurns().index('three', file, agent);
  assert.deepEqual(t1.starts.length, 2);
  // Were it read again, the first prompt would no longer count.
  overwrite(file, '"kind":"human"', '"kind":"humax"');
  append(file, human('three'), said('c'));
  const t2 = await startTurns().index('three', file, agent);
  assert.equal(t2.starts.length, 3, 'two remembered, one new');
  assert.deepEqual(t2.starts.slice(0, 2), t1.starts);
  assert.equal((await startTurns().read(t2, 2, 1))[0].prompt, 'three');
});

test('a transcript written again from scratch, or replaced, is read from its start', async () => {
  const file = newFile();
  append(file, human('one'), said('a'), human('two'), said('b'));
  const turns = startTurns();
  assert.equal((await turns.index('four', file, agent)).starts.length, 2);
  fs.writeFileSync(file, '');
  append(file, human('only'));
  assert.equal((await turns.index('four', file, agent)).starts.length, 1, 'shorter than was read');
  // A different file in its place, longer than what was read.
  const other = `${file}.new`;
  append(other, human('x'), human('y'), human('z'), said('long enough to be longer than what was there'));
  fs.renameSync(other, file);
  const t = await turns.index('four', file, agent);
  assert.equal(t.starts.length, 3);
  assert.deepEqual((await turns.read(t, 0, 3)).map((x) => x.prompt), ['x', 'y', 'z']);
});

test('a long read gives way to everything else between slices', async () => {
  const file = newFile();
  append(file, human('long one'));
  for (let i = 0; i < 40; i++) append(file, records(32), reminder(16), result('z'.repeat(8192)), ran(`step ${i}`));
  append(file, said('finished'));
  const turns = startTurns({ slice: 64 * 1024 });
  const order = [];
  const done = turns.index('five', file, agent).then((t) => { order.push('indexed'); return t; });
  setImmediate(() => order.push('the rest'));
  const t = await done;
  assert.deepEqual(order, ['the rest', 'indexed']);
  const [turn] = await turns.read(t, 0, 1);
  assert.equal(turn.answer, 'finished');
  assert.equal(turn.tools.length, 40);
  // The same, read through without slices, as before: nothing is lost by them.
  const items = [];
  await scan(file, 0, fs.statSync(file).size, (e) => items.push(e.type), { agent, all: true, slice: 64 * 1024 });
  assert.equal(items.filter((x) => x === 'assistant').length, 41);
});

test('reads of one session are done in turn, never over each other', async () => {
  const file = newFile();
  append(file, human('go'));
  for (let i = 0; i < 20; i++) append(file, records(16), ran(`n${i}`));
  const turns = startTurns({ slice: 32 * 1024 });
  const t = await turns.index('six', file, agent);
  const [a, b] = await Promise.all([turns.read(t, 0, 1), turns.read(t, 0, 1)]);
  assert.equal(a[0].tools.length, 20);
  assert.deepEqual(a, b, 'each tool counted once');
  a[0].tools.push({ verb: 'x' });
  assert.equal((await turns.read(t, 0, 1))[0].tools.length, 20, 'what is handed out is a copy');
  assert.ok(db().prepare('SELECT scanned FROM turn_index WHERE session_id = ?').get('six').scanned > 0);
});
