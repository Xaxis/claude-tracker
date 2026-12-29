/**
 * How long finished work takes to land: for each repository, the time from a
 * commit's author date to the moment this machine's origin/<default branch>
 * first held it, and how long its heavy jobs queued.
 *
 * The moves come from the branch's reflog, so a push from here is timed to the
 * second, and one made elsewhere to this machine's next fetch. An amended or
 * rebased commit keeps its first author date, so rework counts. Landing is not
 * deploying: what a repository does after its main moves is not seen here.
 *
 * All the reading is done in one child process (`node src/landing.js`, folders
 * on stdin), because each git started from the tracker itself blocks it while
 * the kernel copies its memory.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gitTop } from './machine.js';

const DAY = 86400e3;
const EVERY = 15 * 60e3;
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 30e3, maxBuffer: 256 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
const tryGit = (...a) => { try { return git(...a).trim(); } catch { return ''; } };

/** The figure `q` of the way up a sorted list, or null. */
const at = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : null);

/** The repositories these folders are in; a folder outside any gives the ones directly inside it. */
export function reposOf(dirs) {
  const tops = new Set();
  for (const d of new Set(dirs)) {
    const top = gitTop(d);
    if (top) { tops.add(top); continue; }
    let names = [];
    try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    // Only a checkout's own .git folder: a worktree's is a file, and it shares its repository's branches.
    for (const n of names) if (n.isDirectory() && fs.existsSync(path.join(d, n.name, '.git', 'HEAD'))) tops.add(path.join(d, n.name));
  }
  return [...tops];
}

/** Every commit that landed since `since`: [{ sha, same, landed, took }] in ms, and the landings themselves. */
export function landingsOf(dir, since) {
  const ref = tryGit(dir, 'symbolic-ref', '-q', 'refs/remotes/origin/HEAD')
    || ['main', 'dev', 'master'].map((b) => `refs/remotes/origin/${b}`).find((r) => tryGit(dir, 'rev-parse', '-q', '--verify', r));
  if (!ref) return null;
  const moves = tryGit(dir, 'log', '-g', '--date=unix', '--format=%H %gd', ref, '--').split('\n')
    .map((l) => /^(\w+) .*@\{(\d+)\}$/.exec(l)).filter(Boolean).map((m) => ({ sha: m[1], t: m[2] * 1000 })).reverse();
  const first = moves.findIndex((m) => m.t >= since);
  // The move before the window says what was there already; a clone's first entry brought everything at once.
  const from = first < 0 ? moves.length : Math.max(1, first);
  const out = { branch: ref.replace('refs/remotes/origin/', ''), moves: [], commits: [] };
  if (from >= moves.length) return out;
  const graph = new Map();
  const log = tryGit(dir, 'log', '--format=%H|%at|%P|%an|%s', ...new Set(moves.slice(from).map((m) => m.sha)), '--not', moves[from - 1].sha, '--');
  for (const l of log.split('\n')) {
    const [sha, authored, parents, ...said] = l.split('|');
    if (sha) graph.set(sha, { t: authored * 1000, parents: parents ? parents.split(' ') : [], same: `${authored}|${said.join('|')}` });
  }
  for (const m of moves.slice(from)) {
    let n = 0;
    for (const todo = [m.sha]; todo.length;) {
      const sha = todo.pop();
      const c = graph.get(sha);
      if (!c) continue;
      graph.delete(sha);   // landed: a later move does not land it again
      todo.push(...c.parents);
      n++;
      if (c.parents.length < 2) out.commits.push({ sha, same: c.same, landed: m.t, took: Math.max(0, m.t - c.t) });
    }
    if (n) out.moves.push(m.t);
  }
  return out;
}

function span(l, from, to) {
  const took = l.commits.filter((c) => c.landed >= from && c.landed < to).map((c) => c.took).sort((a, b) => a - b);
  return { landings: l.moves.filter((t) => t >= from && t < to).length, commits: took.length, p50: at(took, 0.5), p90: at(took, 0.9) };
}

const heavyLog = () => process.env.BOX_HEAVY_LOG || (process.env.BOX_HEAVY_DIR ? path.join(process.env.BOX_HEAVY_DIR, 'heavy.jsonl')
  : path.join(os.homedir(), '.local', 'state', 'box', 'heavy.jsonl'));

/** How long each project's heavy jobs queued since `since`, the longest total first. */
export function queueWaits(since, file = heavyLog()) {
  const by = new Map();
  for (const f of [`${file}.1`, file]) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const l of text.split('\n')) {
      let j;
      try { j = JSON.parse(l); } catch { continue; }
      if (!j || typeof j.wait !== 'number' || !j.project || !(j.asked * 1000 >= since)) continue;
      const p = by.get(j.project) ?? { name: j.project, waits: [], ran: 0, why: {} };
      p.waits.push(j.wait * 1000);
      p.ran += (j.ran ?? 0) * 1000;
      for (const [k, v] of Object.entries(j.why ?? {})) p.why[k] = (p.why[k] ?? 0) + v;
      by.set(j.project, p);
    }
  }
  return [...by.values()].map(({ name, waits, ran, why }) => {
    waits.sort((a, b) => a - b);
    return { name, jobs: waits.length, p50: at(waits, 0.5), p90: at(waits, 0.9), waited: waits.reduce((a, b) => a + b, 0), ran,
      why: Object.entries(why).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null };
  }).sort((a, b) => b.waited - a.waited);
}

/** Both, for these folders: the last day, the last week and the week before it. */
export function measure(dirs, now = Date.now()) {
  const repos = [];
  for (const dir of reposOf(dirs)) {
    const l = landingsOf(dir, now - 14 * DAY);
    if (!l) continue;
    const week = span(l, now - 7 * DAY, now + 1);
    const before = span(l, now - 14 * DAY, now - 7 * DAY);
    if (week.commits || before.commits) repos.push({ name: path.basename(dir), branch: l.branch, day: span(l, now - DAY, now + 1), week, before });
  }
  repos.sort((a, b) => b.week.commits - a.week.commits || a.name.localeCompare(b.name));
  return { at: now, repos, queue: queueWaits(now - DAY) };
}

let latest = null, busy = null, timer = null;

/** The last measurement, or null before the first. */
export const landingView = () => latest;

/** Measure now, in a child of its own; a second ask joins the first. */
export function measureNow(dirs) {
  return busy ??= new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], { stdio: ['pipe', 'pipe', 'ignore'] });
    const kill = setTimeout(() => child.kill('SIGKILL'), 5 * 60e3);
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(kill);
      try { resolve(latest = JSON.parse(out)); } catch { reject(new Error(`could not read how long work takes to land (exit ${code})`)); }
    });
    child.stdin.on('error', () => {});   // the child's own end says what went wrong
    child.stdin.end(JSON.stringify(dirs));
  }).finally(() => { busy = null; });
}

/** Measure every quarter of an hour, the first time once the server has settled. */
export function startLanding(dirs) {
  if (timer) return;
  const go = () => {
    measureNow(dirs()).catch(() => { /* the next one tries again; the panel keeps the last */ });
    timer = setTimeout(go, EVERY).unref();
  };
  timer = setTimeout(go, 20e3).unref();
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(JSON.stringify(measure(JSON.parse(fs.readFileSync(0, 'utf8')))));
}
