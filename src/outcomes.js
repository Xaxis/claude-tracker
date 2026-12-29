import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, DB_PATH, discoverProfiles } from './paths.js';
import { machine } from './replica.js';

/**
 * The outcome log: for each thing asked of a coding agent here, who worked on
 * it with which provider and model, what was committed for it and when that
 * landed, for Overlook to judge what helps by the time it takes. It says only
 * what the transcripts and git show, and null for the rest (README, "The
 * outcome log").
 *
 * The reading is a child's (outcomes-read.js), a pass every few minutes into a
 * database of its own, so neither the server nor its index waits for it.
 */

export const STORE = path.join(DATA_DIR, 'outcomes.db');
const EVERY = 5 * 60e3, CATCH_UP = 20e3, FIRST = 60e3;
const BUDGET = 8 * 1024 ** 3;            // bytes one pass reads
const MOST = 15 * 60e3;

let timer = null, child = null;

/** Read what is new, in a child; resolves with what it did. */
export function readOutcomes({ dirs, directorProfiles = [], budget = BUDGET, store = STORE, index = DB_PATH, profiles = discoverProfiles().map((p) => p.dir), id = machine().id }) {
  return new Promise((resolve, reject) => {
    child = spawn(process.execPath, [path.join(import.meta.dirname, 'outcomes-read.js')], { stdio: ['pipe', 'pipe', 'pipe'] });
    const kill = setTimeout(() => child?.kill('SIGKILL'), MOST);
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { err = (err + d).slice(-2000); });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(kill);
      child = null;
      try { resolve(JSON.parse(out)); } catch { reject(new Error(/^\w*Error: .*/m.exec(err)?.[0] ?? `exit ${code}`)); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ store, index, profiles, machine: id, directorProfiles, dirs, budget }));
  });
}

/** Keep it read: the first pass once the server has settled, then every few minutes, sooner while there is more to read. */
export function startOutcomes({ dirs, directorProfiles }) {
  if (timer) return;
  const go = async () => {
    let next = EVERY;
    try { if ((await readOutcomes({ dirs: dirs(), directorProfiles: directorProfiles() })).behind) next = CATCH_UP; }
    catch (err) { console.error('outcomes:', err.message); }
    timer = setTimeout(go, next).unref();
  };
  timer = setTimeout(go, FIRST).unref();
}

export function stopOutcomes() { clearTimeout(timer); timer = null; child?.kill(); }

/**
 * The outcomes that changed after `after`, the oldest change first, and the
 * cursor to ask with next. A cursor of a log since made anew starts it over.
 */
export function outcomesSince(after, limit, store = STORE) {
  if (!fs.existsSync(store)) return { outcomes: [], next: String(after || '0') };
  const d = new DatabaseSync(store, { readOnly: true });
  try {
    d.exec('PRAGMA busy_timeout = 2000');
    const epoch = d.prepare("SELECT value FROM meta WHERE key = 'epoch'").get()?.value ?? '';
    const [of, n] = String(after ?? '').split('.');
    let seq = of === epoch && /^\d+$/.test(n ?? '') ? Number(n) : 0;
    const rows = d.prepare('SELECT seq, rev, doc FROM outcomes WHERE seq > ? ORDER BY seq LIMIT ?').all(seq, limit);
    if (rows.length) seq = rows[rows.length - 1].seq;
    return { outcomes: rows.map((r) => ({ ...JSON.parse(r.doc), rev: r.rev })), next: `${epoch}.${seq}` };
  } finally { d.close(); }
}
