import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOME } from '../paths.js';

/** What the providers share: reading small files, and telling a database's size and age. */

export const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
export const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
export const isDir = (d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } };
export const ms = (v) => {
  if (v == null) return null;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};
/** A time as SQLite's datetime() writes it, "YYYY-MM-DD HH:MM:SS", is UTC; anything else as ms() reads it. */
export const utc = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(v) ? ms(`${v.replace(' ', 'T')}Z`) : ms(v));
export const home = () => os.homedir();
/** XDG's data folder, which some agents keep on macOS as well. */
export const dataHome = () => process.env.XDG_DATA_HOME || path.join(home(), '.local', 'share');

export function statFile(f) {
  try { const s = fs.statSync(f); return s.isFile() ? { path: f, size: s.size, mtime: Math.floor(s.mtimeMs) } : null; } catch { return null; }
}

/**
 * A SQLite database as one file: its size and age with its write-ahead log's,
 * since a database in WAL mode takes its writes there first.
 */
export function statDb(f) {
  const db = statFile(f);
  if (!db) return null;
  const wal = statFile(`${f}-wal`);
  return { path: f, size: db.size + (wal?.size ?? 0), mtime: Math.max(db.mtime, wal?.mtime ?? 0) };
}

/** The database a changed path stands for: itself, or the one whose -wal or -shm it is. */
export const dbOf = (p) => p.replace(/-(?:wal|shm|journal)$/, '');

export const hasTable = (conn, name) => !!conn.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
export const columns = (conn, table) => new Set(conn.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all().map((c) => c.name));

/** A JWT's claims, unverified: only to read whom it names. */
export function claims(jwt) {
  try { return JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString('utf8')); } catch { return null; }
}

/** A JSON column, parsed; null when it is not JSON. */
export const parse = (s) => { try { return typeof s === 'string' ? JSON.parse(s) : s ?? null; } catch { return null; } };

/** Whether a process runs a script whose path matches `re`: the agent run by node or bun. */
export const runs = (p, re) => /^(?:node|nodejs|MainThread|bun)/.test(p.comm) && p.argv.slice(1, 4).some((a) => re.test(a));

/** Busy while the session wrote in the last few seconds; agents in a database say no more. */
export const recentlyWritten = (at, now) => (at && now - at < 10_000 ? 'busy' : 'idle');

/** On one line, and at most `n` characters. */
export const short = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
/** What a terminal was sent, without its colours and other codes. */
// eslint-disable-next-line no-control-regex
export const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
export const tilde = (p) => (p.startsWith(`${HOME}/`) ? `~${p.slice(HOME.length)}` : p);

/** Where a program is: on PATH, or where a user's own are put, which a service's PATH can lack. Null when it is not there. */
export function programFile(name) {
  const dirs = [...String(process.env.PATH ?? '').split(path.delimiter), path.join(home(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const d of dirs) {
    if (!d) continue;
    const f = path.join(d, name);
    try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch { /* not there */ }
  }
  return null;
}
