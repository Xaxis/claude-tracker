import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ownerLines, slim } from '../src/prompts.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-prompts-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const user = (sessionId, content, extra = {}) => ({
  type: 'user', sessionId, origin: { kind: 'human' }, cwd: '/Users/me/Projects/app', timestamp: '2026-12-07T10:00:00.000Z', gitBranch: 'main', message: { role: 'user', content }, ...extra,
});

test('a kept line says what it is and nothing more: no image, no tool output, nothing Claude said', () => {
  const big = 'x'.repeat(20_000);
  const s = slim(JSON.stringify(user('s1', [
    { type: 'text', text: 'fix the login' },
    { type: 'image', source: { type: 'base64', data: big } },
  ], { uuid: 'u1', requestId: 'r1' })));
  assert.deepEqual(s.message.content, [{ type: 'text', text: 'fix the login' }]);
  assert.equal(s.cwd, '/Users/me/Projects/app');
  assert.equal(s.uuid, undefined);
  assert.ok(JSON.stringify(s).length < 600);
  const result = slim(JSON.stringify(user('s1', [{ type: 'tool_result', content: big }])));
  assert.deepEqual(result.message.content, [{ type: 'tool_result' }], 'still marked a tool result, so the reader skips it');
  assert.equal(slim(JSON.stringify(user('s1', big))).message.content.length, 8000);
  assert.deepEqual(slim(JSON.stringify({ type: 'ai-title', sessionId: 's1', aiTitle: 'Login fix' })), { type: 'ai-title', sessionId: 's1', aiTitle: 'Login fix', customTitle: undefined });
  assert.equal(slim(JSON.stringify({ type: 'assistant', sessionId: 's1', message: { content: '"kind":"human"' } })), null);
  assert.equal(slim('{"kind":"human" not json'), null);
});

test('a message typed while the session was busy is kept, as Claude Code queued it', () => {
  const queued = (prompt, origin = { kind: 'human' }) => JSON.stringify({
    type: 'attachment', sessionId: 's1', cwd: '/Users/me/Projects/app', timestamp: '2026-12-07T10:05:00.000Z', gitBranch: 'main', entrypoint: 'cli',
    attachment: { type: 'queued_command', prompt, commandMode: 'prompt', origin, humanTurn: true, source_uuid: 'x' },
  });
  assert.deepEqual(slim(queued('and the sidebar too')), {
    type: 'attachment', sessionId: 's1', isSidechain: undefined, isMeta: undefined, entrypoint: 'cli',
    cwd: '/Users/me/Projects/app', timestamp: '2026-12-07T10:05:00.000Z', gitBranch: 'main',
    attachment: { type: 'queued_command', prompt: 'and the sidebar too', commandMode: 'prompt', origin: { kind: 'human' } },
  });
  assert.deepEqual(slim(queued([{ type: 'text', text: 'see this' }, { type: 'image', source: { data: 'x'.repeat(9000) } }])).attachment.prompt, [{ type: 'text', text: 'see this' }]);
  assert.equal(slim(queued('x'.repeat(20_000))).attachment.prompt.length, 8000);
  // Not the owner's: a task's own notice.
  assert.equal(slim(queued('a task finished', { kind: 'task-notification' })), null);
});

test('read a pass at a time from where the reader left off, stopping once the answer is big enough', () => {
  const prof = path.join(root, '.claude');
  const dir = path.join(prof, 'projects', '-Users-me-Projects-app');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 's1.jsonl');
  const noise = JSON.stringify({ type: 'assistant', sessionId: 's1', message: { content: 'y'.repeat(5000) } });
  const lines = [];
  for (let i = 0; i < 40; i++) lines.push(JSON.stringify(user('s1', `prompt ${i} ${'z'.repeat(100)}`)), noise);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  const size = fs.statSync(file).size;

  const got = [];
  let cursor = {};
  let passes = 0;
  for (;;) {
    const r = ownerLines({ cursor, profiles: [prof], max: 1000 });
    passes++;
    got.push(...r.lines.map((l) => JSON.parse(l).message.content));
    cursor = r.cursor;
    if (!r.behind) break;
    assert.ok(r.lines.length >= 1 && r.lines.length <= 8, `a pass stops once past max: ${r.lines.length}`);
  }
  assert.ok(passes > 4);
  assert.deepEqual(got, lines.filter((_, i) => i % 2 === 0).map((l) => JSON.parse(l).message.content), 'each prompt once, in order');
  assert.deepEqual(cursor, { [file]: { offset: size } });

  // A line half written waits for the next pass, whole.
  fs.appendFileSync(file, JSON.stringify(user('s1', 'half')).slice(0, 40));
  assert.deepEqual(ownerLines({ cursor, profiles: [prof] }).lines, []);
  fs.appendFileSync(file, `${JSON.stringify(user('s1', 'half')).slice(40)}\n`);
  assert.deepEqual(ownerLines({ cursor, profiles: [prof] }).lines.map((l) => JSON.parse(l).message.content), ['half']);

  // The budget caps what one pass reads, and what's left is said.
  const tight = ownerLines({ cursor: {}, profiles: [prof], budget: 20_000 });
  assert.ok(tight.cursor[file].offset <= 20_000);
  assert.equal(tight.behind, fs.statSync(file).size - tight.cursor[file].offset);

  // Unknown and older than the first look back: marked read, not read.
  const old = ownerLines({ cursor: {}, profiles: [prof], since: Date.now() + 60_000 });
  assert.deepEqual([old.lines, old.cursor[file].offset, old.behind], [[], fs.statSync(file).size, 0]);
  // Gone: forgotten.
  assert.deepEqual(ownerLines({ cursor: { '/nowhere.jsonl': { offset: 5 } }, profiles: [path.join(root, 'none')] }).cursor, {});
});
