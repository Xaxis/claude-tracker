import fs from 'node:fs';
import { db } from './db.js';

/**
 * A session's turns, from its transcript: where each one starts, by byte, and
 * what it asked, did and said. A turn is one prompt a person (or the director)
 * typed and all that followed it; slash commands are not turns.
 *
 * Transcripts only grow, and some grow to gigabytes: on the devbox one turn ran
 * to 4.7 GB of data-flow records, reminders and tool results. Read whole each
 * time it ended, it held the event loop for 40 seconds. So nothing is read
 * twice. Where turns start is kept up with from where the last look stopped,
 * and kept in the database, so a restart carries on rather than reading every
 * transcript again. A turn that is over is summed up once; the one still going,
 * from where its summary got to. Every read gives way to the rest of the
 * tracker between slices, so a long one holds up nothing, and only lines that
 * can hold a prompt or an answer are parsed.
 */

// As much as is read at a time, and the longest line read at all: longer ones are huge tool results.
const SLICE_BYTES = Number(process.env.CLAUDE_TRACKER_TURN_SLICE) || 8 * 1024 * 1024;
const KEEP_DONE = 64;          // finished turns kept summed up, per session
const KEEP_IDLE_MS = 3600e3;   // a session not asked about for this long is forgotten (the database keeps its index)
const SAVE_MS = 30_000;        // how often a growing index is written back, when no turn has started since

const pause = () => new Promise((r) => setImmediate(r));

/**
 * Each wanted entry of a transcript between two byte offsets, with where it
 * starts, `slice` bytes at a time with a pause between; resolves to where the
 * last whole line ended. A line longer than a slice - a huge tool result - is
 * stepped over unread. `agent` says which lines are wanted.
 */
export async function scan(file, from, to, fn, { agent, all = false, slice = SLICE_BYTES }) {
  if (to <= from) return from;
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(Math.min(slice, Math.max(65536, to - from)));
  let pos = from, skipping = false, first = true;
  try {
    while (pos < to) {
      if (!first) await pause();
      first = false;
      const len = fs.readSync(fd, buf, 0, Math.min(buf.length, to - pos), pos);
      if (!len) break;
      const end = buf.subarray(0, len).lastIndexOf(10);
      if (end < 0) {
        // A line longer than the buffer, or one still being written.
        if (len < buf.length) break;
        pos += len; skipping = true;
        continue;
      }
      let at = 0;
      if (skipping) { at = buf.indexOf(10) + 1; skipping = false; }
      while (at <= end) {
        const nl = buf.indexOf(10, at);
        if (agent.turnLine(buf, at, nl, all)) {
          let e;
          try { e = JSON.parse(buf.toString('utf8', at, nl)); } catch { e = null; /* not a whole entry */ }
          if (e) fn(e, pos + at);
        }
        at = nl + 1;
      }
      pos += end + 1;
    }
  } finally { fs.closeSync(fd); }
  return pos;
}

/** A turn's summary, from its entries in order. */
function summing(agent, n, origins) {
  const state = { origins };
  const turn = { n, at: null, prompt: null, answer: null, tools: [] };
  return {
    add(e) {
      for (const it of agent.read(e, state)) {
        if (it.kind === 'prompt' && !it.command && turn.prompt == null) { turn.prompt = it.text; turn.at = it.at; }
        else if (it.kind === 'text') {
          turn.answer = it.text; turn.tools.push(...it.tools);
          // Ended on a limit, a lapsed sign-in, an API failure: no answer, and no use nudging until it is over.
          if (it.failure) turn.error = it.failure; else delete turn.error;
        } else if (it.kind === 'note' && it.text === 'interrupted') turn.interrupted = true;
      }
    },
    /** As it stands: tools called since it last wrote count too. */
    get: () => ({ ...turn, tools: [...turn.tools, ...(state.tools ?? [])].map((x) => ({ verb: x.verb, what: x.what })) }),
  };
}

/**
 * The turns of every session asked about. `index(id, path, agent)` brings a
 * session's index up to its transcript as it is now, read as its provider's
 * `session` (providers/index.js) reads it; `read(t, from, limit)` sums up turns
 * `from` (0-based) on, at most `limit` of them. Both resolve once their reading
 * is done, and a session's reads are done one at a time, in the order asked.
 */
export function startTurns({ slice = SLICE_BYTES } = {}) {
  const d = db();
  const q = {
    get: d.prepare('SELECT path, ino, scanned, starts, origins FROM turn_index WHERE session_id = ?'),
    put: d.prepare(`INSERT INTO turn_index (session_id, path, ino, scanned, starts, origins, at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET path = excluded.path, ino = excluded.ino, scanned = excluded.scanned,
        starts = excluded.starts, origins = excluded.origins, at = excluded.at`),
  };
  const all = new Map();   // session id -> its index

  function load(id, file, agent) {
    const t = { id, agent, path: file, ino: null, scanned: 0, starts: [], state: {}, done: new Map(), open: null, chain: Promise.resolve(), savedAt: 0, saved: 0, used: Date.now() };
    try {
      const r = q.get.get(id);
      if (r?.path === file) {
        const starts = JSON.parse(r.starts);
        if (Array.isArray(starts)) Object.assign(t, { ino: r.ino, scanned: r.scanned, starts, state: { origins: !!r.origins }, saved: starts.length });
      }
    } catch { /* read from the start */ }
    return t;
  }

  function save(t, force) {
    if (!force && t.starts.length === t.saved && Date.now() - t.savedAt < SAVE_MS) return;
    try {
      q.put.run(t.id, t.path, t.ino, t.scanned, JSON.stringify(t.starts), t.state.origins ? 1 : 0, Date.now());
      t.saved = t.starts.length; t.savedAt = Date.now();
    } catch { /* next time */ }
  }

  /** Run `fn` once the session's earlier reads are done. */
  const serial = (t, fn) => (t.chain = t.chain.then(fn, fn));

  async function catchUp(t) {
    let st;
    try { st = fs.statSync(t.path); } catch { return t; }
    // Rewritten from scratch, or a different file at the same path: read again from its start.
    if (st.size < t.scanned || (t.ino != null && t.ino !== st.ino)) {
      Object.assign(t, { scanned: 0, starts: [], state: {}, done: new Map(), open: null, saved: -1 });
    }
    t.ino = st.ino;
    if (st.size === t.scanned) return t;
    t.scanned = await scan(t.path, t.scanned, st.size, (e, at) => {
      if (t.agent.read(e, t.state).some((i) => i.kind === 'prompt' && !i.command)) t.starts.push(at);
    }, { agent: t.agent, slice });
    save(t, t.starts.length !== t.saved);
    return t;
  }

  async function summary(t, i) {
    const last = i === t.starts.length - 1;
    if (!last) {
      const kept = t.done.get(i);
      if (kept) { t.done.delete(i); t.done.set(i, kept); return kept; }
    }
    const end = t.starts[i + 1] ?? t.scanned;
    let o = t.open?.i === i ? t.open : null;
    if (!o) {
      o = { i, to: t.starts[i], sum: summing(t.agent, i + 1, t.state.origins) };
      if (last) t.open = o;
    }
    o.to = await scan(t.path, o.to, end, (e) => o.sum.add(e), { agent: t.agent, all: true, slice });
    const turn = o.sum.get();
    if (!last) {
      if (t.open === o) t.open = null;
      t.done.set(i, turn);
      if (t.done.size > KEEP_DONE) t.done.delete(t.done.keys().next().value);
    }
    return turn;
  }

  return {
    index(id, file, agent) {
      let t = all.get(id);
      if (!t || t.path !== file) { t = load(id, file, agent); all.set(id, t); }
      t.used = Date.now();
      for (const [k, x] of all) if (Date.now() - x.used > KEEP_IDLE_MS) all.delete(k);
      return serial(t, () => catchUp(t));
    },
    read(t, from, limit) {
      return serial(t, async () => {
        const out = [];
        for (let i = Math.max(0, from); i < Math.min(t.starts.length, from + limit); i++) out.push(await summary(t, i));
        return out.map((x) => ({ ...x, tools: x.tools.slice() }));
      });
    },
  };
}
