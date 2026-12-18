import fs from 'node:fs';
import path from 'node:path';
import { HOME, discoverProfiles } from './paths.js';

/**
 * What the owner typed to Claude Code on this machine, for a reader on
 * another one: the owner's director (Overlook's, which reads it to understand
 * what they are after) asks through the machine it runs on, over the sync link.
 *
 * Only the transcript lines that can hold a prompt the owner typed or a
 * session's title are kept, found by a byte search, so the megabytes of tool
 * output are never decoded. Each kept line is cut down to the fields that say
 * what it is, so a pasted image or a tool's result never travels. Deciding
 * which of them are the owner talking stays with the reader, as it does for
 * this machine's own transcripts there.
 *
 * The reader keeps the cursor (where each transcript was read up to), so a
 * batch it never stored is simply read again.
 */

const HUMAN = Buffer.from('"kind":"human"');
const TITLE = Buffer.from('-title"');
const NL = 0x0a;
const CHUNK = 4 * 1024 * 1024;
/** A prompt's text past this is cut: the reader keeps 2,000 characters. */
const TEXT_MAX = 8000;

/** Every session transcript under a profile's `projects/` (not subagents', which sit a level down). */
function transcripts(profileDir) {
  const root = path.join(profileDir, 'projects');
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    let files = [];
    try { files = fs.readdirSync(path.join(root, d.name), { withFileTypes: true }); } catch { continue; }
    for (const f of files) if (f.isFile() && f.name.endsWith('.jsonl')) out.push(path.join(root, d.name, f.name));
  }
  return out;
}

const cut = (t) => (t.length > TEXT_MAX ? t.slice(0, TEXT_MAX) : t);

/**
 * A matched line with only what says what it is: a title, a user line with
 * its text, or a message typed while the session was busy. A tool result is kept as a bare marker, so the reader still knows
 * the line was no prompt. Null for anything else.
 */
export function slim(line) {
  let j;
  try { j = JSON.parse(line); } catch { return null; }
  if (!j || typeof j !== 'object' || typeof j.sessionId !== 'string') return null;
  if (j.type === 'ai-title' || j.type === 'custom-title') {
    return { type: j.type, sessionId: j.sessionId, aiTitle: j.aiTitle, customTitle: j.customTitle };
  }
  // What the owner typed while the session was busy: Claude Code keeps it as a queued command,
  // not a user line. Sent as itself, its text cut like a prompt's.
  const q = j.type === 'attachment' ? j.attachment : null;
  if (q?.type === 'queued_command' && q.origin?.kind === 'human') {
    const p = q.prompt;
    const prompt = typeof p === 'string' ? cut(p)
      : Array.isArray(p) ? p.flatMap((b) => (b?.type === 'text' && typeof b.text === 'string' ? [{ type: 'text', text: cut(b.text) }] : []))
      : null;
    return {
      type: 'attachment', sessionId: j.sessionId,
      isSidechain: j.isSidechain, isMeta: j.isMeta, entrypoint: j.entrypoint,
      cwd: j.cwd, timestamp: j.timestamp, gitBranch: j.gitBranch,
      attachment: { type: 'queued_command', prompt, commandMode: q.commandMode, origin: { kind: 'human' } },
    };
  }
  if (j.type !== 'user' || j.origin?.kind !== 'human') return null;
  const c = j.message?.content;
  const content = typeof c === 'string' ? cut(c)
    : Array.isArray(c) ? c.flatMap((b) => {
      if (b?.type === 'text' && typeof b.text === 'string') return [{ type: 'text', text: cut(b.text) }];
      if (b?.type === 'tool_result') return [{ type: 'tool_result' }];
      return [];
    })
    : null;
  return {
    type: 'user', sessionId: j.sessionId, origin: { kind: 'human' },
    isSidechain: j.isSidechain, isMeta: j.isMeta, isCompactSummary: j.isCompactSummary,
    entrypoint: j.entrypoint, cwd: j.cwd, timestamp: j.timestamp, gitBranch: j.gitBranch,
    message: { content },
  };
}

/**
 * Reads `file` from `from`, a whole line at a time, until `budget` bytes are
 * read or `full()` says the answer is big enough. Returns where it stopped.
 */
function readFrom(file, from, budget, onLine, full) {
  const fd = fs.openSync(file, 'r');
  try {
    const end = Math.min(fs.fstatSync(fd).size, from + budget);
    let pos = from, done = from;
    let carry = Buffer.alloc(0);
    while (pos < end && !full()) {
      const chunk = Buffer.alloc(Math.min(CHUNK, end - pos));
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
      if (!n) break;
      pos += n;
      const buf = carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
      const base = pos - buf.length;
      let start = 0;
      for (;;) {
        const nl = buf.indexOf(NL, start);
        if (nl < 0) break;
        const line = buf.subarray(start, nl);
        if (line.indexOf(HUMAN) >= 0 || line.indexOf(TITLE) >= 0) onLine(line.toString('utf8'));
        start = nl + 1;
        done = base + start;
        if (full()) return done;
      }
      // A line longer than all that is left to read waits, whole, for the next ask.
      carry = Buffer.from(buf.subarray(start));
    }
    return done;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * What is new in every transcript here since `cursor`: the kept lines, the
 * cursor after them, and how many bytes are still unread. A transcript first
 * seen is read from its start only if it changed after `since` (ms); one last
 * changed before is marked read without reading it. At most `budget` bytes
 * are read, and the answer stops after the line that takes it past `max`.
 */
export function ownerLines({ cursor = {}, since = 0, budget = 256 * 1024 ** 2, max = 1024 ** 2, profiles = discoverProfiles().map((p) => p.dir) } = {}) {
  const was = cursor && typeof cursor === 'object' && !Array.isArray(cursor) ? cursor : {};
  const next = {};
  const lines = [];
  let size = 0, left = budget, behind = 0;
  const full = () => size >= max;
  for (const file of profiles.flatMap(transcripts)) {
    let st;
    try { st = fs.statSync(file); } catch { continue; }
    const k = was[file];
    const known = k && Number.isSafeInteger(k.offset) && k.offset >= 0 ? k.offset : null;
    if (known === null && st.mtimeMs < since) { next[file] = { offset: st.size }; continue; }
    // Rewritten shorter: read again from the start (the reader keeps each prompt once).
    const from = known !== null && known <= st.size ? known : 0;
    if (from >= st.size || left <= 0 || full()) { next[file] = { offset: from }; behind += st.size - from; continue; }
    let to = from;
    try {
      to = readFrom(file, from, left, (line) => {
        const s = slim(line);
        if (!s) return;
        const text = JSON.stringify(s);
        lines.push(text);
        size += text.length + 1;
      }, full);
    } catch { /* gone, or unreadable: tried again next time */ }
    left -= to - from;
    behind += st.size - to;
    next[file] = { offset: to };
  }
  // `queued`: these lines include what the owner typed while a session was busy (from
  // 2026-12-18), so a reader that missed them may read its last days again once.
  return { lines, cursor: next, behind, home: HOME, queued: true };
}
