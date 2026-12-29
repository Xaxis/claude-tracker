import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { DATA_DIR, HOME, discoverProfiles } from './paths.js';
import { gitTop, encodedProject, SYSTEM_PATH } from './machine.js';
import { CORES } from './names.js';

/**
 * Who is filling the disks, and who leaves things behind.
 *
 * Parallel sessions write scratchpads, worktrees, test runs and caches all
 * over the box, and nothing says whose they are or whether anyone still needs
 * them: on 2026-10-07 and 10-08 the root disk hit 100% and gates failed with
 * ENOSPC, and on 2026-11-13 one ended session's scratchpad alone held 56 GB,
 * Node's compile cache 40 GB and one project's test runs thirty 600 MB folders.
 *
 * A survey walks the places that fill (the temp dir, Claude's scratchpads,
 * home, its caches, every projects folder and each repo's worktrees) with du at
 * idle disk priority, in the background, a few times a day. Each folder goes to
 * the project it belongs to: a scratchpad by the session folder it is in, a
 * worktree by its repo, a temp folder by its name (my-app-release is my-app's,
 * and a prefix in temp-prefixes.json names more). What nobody still uses is a leftover: an
 * ended session's scratchpad, a worktree no session has touched for a week, a
 * project's temp folder idle three days.
 *
 * The survey itself never deletes. Where a tool cleans up safely (tmp-sweep, wt
 * prune, a cache's own prune), it recommends the command, and the owner can run
 * it from the dashboard (cleanup.js) after seeing its dry run.
 *
 * On macOS du is BSD's (GNU's gdu where Homebrew put it), mounts come from
 * `mount`, and the folders macOS asks the owner before opening (Desktop,
 * Documents, Downloads, other apps' data) are left alone: a background survey
 * must never pop up a dialog.
 */

const FILE = () => path.join(DATA_DIR, 'storage.json');
const HISTORY = () => path.join(DATA_DIR, 'storage-history.json');
const DAY = 86400e3;
const EVERY = 3 * 3600e3;          // a survey every three hours
const FIRST = 90e3;                // the first a minute and a half after start
const LEFT_SCRATCH_DAYS = 3;       // tmp-sweep's rule for an ended session's scratchpad
const LEFT_WORKTREE_DAYS = 7;
const LEFT_TEMP_DAYS = 3;
const SMALL = 50 * 2 ** 20;        // below this a folder is not worth a line

// The platform, which a test may set to survey as macOS would on any machine.
const MAC = () => (process.env.CLAUDE_TRACKER_PLATFORM || process.platform) === 'darwin';
const canSurvey = () => MAC() || process.platform === 'linux';
const exists = (p) => { try { fs.accessSync(p); return true; } catch { return false; } };
const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

/* --- du ---------------------------------------------------------------------- */

// Tools are found on the system's own folders too: a macOS service starts with a short PATH.
export const toolEnv = () => ({ ...process.env, PATH: SYSTEM_PATH() });
const works = (cmd, args) => { try { execFileSync(cmd, args, { stdio: 'ignore', timeout: 3000, env: toolEnv() }); return true; } catch { return false; } };
const memo = (fn) => { let v; return () => (v ??= fn()); };
// Idle disk priority: ionice on Linux, macOS's background policy (throttled disk and CPU) there.
export const lowPriority = memo(() => (MAC()
  ? works('taskpolicy', ['-b', 'true']) ? ['taskpolicy', '-b', 'nice', '-n', '19'] : ['nice', '-n', '19']
  : works('ionice', ['-c3', 'true']) ? ['ionice', '-c3', 'nice', '-n', '19'] : ['nice', '-n', '19']));
// GNU du says how fresh each folder is; on macOS that is Homebrew's gdu, when it is there.
const gnuDu = memo(() => (!MAC() ? 'du' : works('gdu', ['--version']) ? 'gdu' : null));

/** The latest change to a folder or anything directly in it: BSD du's stand-in for GNU's --time. */
function newestIn(dir) {
  let newest = 0;
  try { newest = fs.statSync(dir).mtimeMs; } catch { return null; }
  let names = [];
  try { names = fs.readdirSync(dir).slice(0, 500); } catch { return newest; }
  for (const n of names) { try { newest = Math.max(newest, fs.lstatSync(path.join(dir, n)).mtimeMs); } catch { /* gone */ } }
  return newest;
}

/**
 * Disk usage of each folder under `dirs`, `depth` levels down: [{path, bytes,
 * newest}] where newest is the latest change to anything inside (du --time).
 * At idle disk priority, so a survey never slows anyone's work.
 */
function du(dirs, depth, timeoutMs = 30 * 60e3) {
  dirs = dirs.filter(isDir);
  if (!dirs.length) return Promise.resolve([]);
  const [cmd, ...pre] = lowPriority();
  return new Promise((resolve) => {
    const out = [];
    let rest = '';
    const gnu = gnuDu();
    const args = gnu
      ? [gnu, '-x', '--block-size=1', '--time', '--time-style=+%s', `--max-depth=${depth}`, '--', ...dirs]
      : ['du', '-x', '-k', '-d', String(depth), '--', ...dirs];
    const child = spawn(cmd, [...pre, ...args], { stdio: ['ignore', 'pipe', 'ignore'], env: toolEnv() });
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop();
      for (const l of lines) {
        const m = gnu ? /^(\d+)\t(\d+)\t(.*)$/.exec(l) : /^(\d+)\t(.*)$/.exec(l);
        if (!m) continue;
        if (gnu) out.push({ path: m[3], bytes: Number(m[1]), newest: Number(m[2]) * 1000 });
        else out.push({ path: m[2], bytes: Number(m[1]) * 1024, newest: null });
      }
    });
    const done = () => {
      clearTimeout(timer);
      if (!gnu) for (const e of out) e.newest = newestIn(e.path);
      resolve(out);
    };
    child.on('error', done);
    child.on('close', done);
  });
}

/* --- whose a folder is --------------------------------------------------------- */

// Temp folders named for a project by a short prefix of its tools' own ("ma-run-1" for
// my-app): the owner's to say, in the data folder's temp-prefixes.json, {"ma": "my-app"}.
const PREFIXES = () => path.join(DATA_DIR, 'temp-prefixes.json');
function prefixes() {
  try {
    const d = JSON.parse(fs.readFileSync(PREFIXES(), 'utf8'));
    return Object.fromEntries(Object.entries(d ?? {}).filter(([k, v]) => /^[a-z]+$/.test(k) && typeof v === 'string')
      .map(([k, v]) => [k, v.toLowerCase()]));
  } catch { return {}; }
}
// Shared caches: anyone's, nobody's to clean by hand.
const CACHES = /^(?:\.cache|\.npm|\.yarn|\.yarn-cache|\.pnpm-store|\.bun|\.cargo|\.rustup|\.gradle|\.m2|\.nuget|\.local\/share\/pnpm|node-compile-cache|\.node-gyp|\.electron|\.deno|go|\.android|\.rembg)$/i;

/** How Claude Code names a directory's project folder: every character but a letter or digit is a dash. */
const encode = (dir) => dir.replace(/[^A-Za-z0-9]/g, '-');

/**
 * Names folders by their project: the projects (a name and its checkout) and
 * the rules that recognize a folder of theirs by its name.
 */
function namer(projects) {
  const aliases = prefixes();
  const byLower = new Map();
  for (const p of projects) byLower.set(p.name.toLowerCase(), p.name);
  const stems = [];
  for (const p of projects) {
    const lower = p.name.toLowerCase();
    stems.push([lower, p.name]);
    const stem = lower.split('.')[0];
    if (stem.length >= 4 && stem !== lower) stems.push([stem, p.name]);
  }
  stems.sort((a, b) => b[0].length - a[0].length);
  return (entry) => {
    const n = entry.toLowerCase().replace(/^\.+/, '');
    for (const [stem, name] of stems) {
      if (stem.length < 4 && n !== stem) continue;
      if (n === stem || (n.startsWith(stem) && /[-_.]/.test(n[stem.length]))) return name;
    }
    const alias = /^([a-z]+)[-_]/.exec(n)?.[1];
    if (alias && aliases[alias]) return byLower.get(aliases[alias]) ?? null;
    return null;
  };
}

/* --- what is still in use ------------------------------------------------------ */

/** When a session last wrote its transcript, in any profile; null when none is left. */
function transcriptAt(profiles, encoded, sessionId) {
  let at = null;
  for (const pr of profiles) {
    try {
      const t = fs.statSync(path.join(pr.dir, 'projects', encoded, `${sessionId}.jsonl`)).mtimeMs;
      if (at == null || t > at) at = t;
    } catch { /* not in this profile */ }
  }
  return at;
}

/* --- the survey ------------------------------------------------------------------ */

let running = null;
let timer = null;

/**
 * Walk the disks and write what was found to storage.json. `context()` gives
 * {sessions: [{sessionId, parkedJobId, cwd, name}], projectOf(dir)} at the moment
 * the survey starts. One survey at a time; a second ask joins the first.
 */
let lastContext = () => ({ sessions: [], recentDirs: [] });
/** Survey again, after any survey already under way, with the context the last one had (after a cleanup). */
export async function resurvey() {
  if (running) await running.catch(() => {});
  return survey(lastContext);
}

export function survey(context) {
  lastContext = context;
  if (running) return running;
  running = (async () => {
    const t0 = Date.now();
    try {
      const result = await walk(context(), t0);
      result.took = Date.now() - t0;
      writeJson(FILE(), result);
      remember(result);
      return result;
    } finally {
      running = null;
    }
  })();
  return running;
}

export const surveying = () => !!running;

/** Survey in the background: soon after start, then every few hours. */
export function startSurveys(context) {
  if (timer || !canSurvey()) return;
  const go = () => survey(context).catch((err) => console.error('storage survey:', err.message));
  const last = readJson(FILE());
  const wait = last?.at ? Math.max(FIRST, last.at + EVERY - Date.now()) : FIRST;
  timer = setTimeout(function again() { go().finally(() => { timer = setTimeout(again, EVERY); timer.unref?.(); }); }, wait);
  timer.unref?.();
}

export function stopSurveys() { clearTimeout(timer); timer = null; }

function writeJson(f, v) {
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v));
  fs.renameSync(tmp, f);
}
function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }

/** The projects folders: where the repos of every session the tracker has seen live. */
function projectRoots(sessions, extra = []) {
  const roots = new Map();
  const consider = (dir) => {
    if (!dir) return;
    const top = repoTop(dir);
    if (!top) return;
    const parent = real(path.dirname(top));
    if (parent === real(HOME) || parent === '/' || !isDir(parent)) return;
    roots.set(parent, (roots.get(parent) ?? 0) + 1);
  };
  for (const s of sessions) consider(s.cwd);
  for (const d of extra) consider(d);
  return [...roots.keys()];
}

/** The main checkout a directory belongs to (a worktree counts as its repo), or null. */
const repoTop = gitTop;

async function walk({ sessions = [], recentDirs = [] }, now) {
  const uid = process.getuid?.() ?? 0;
  const top = process.env.CLAUDE_TRACKER_TMP || '/tmp';
  const shared = real(os.tmpdir() === top || !isDir(top) ? os.tmpdir() : top);
  // macOS has two: /tmp, and each user's own (/var/folders/…/T) where Node keeps its caches.
  const tmps = MAC() ? [...new Set([shared, real(os.tmpdir())])] : [shared];
  const tmp = tmps.find((t) => isDir(path.join(t, `claude-${uid}`))) ?? shared;
  const scratch = path.join(tmp, `claude-${uid}`);
  const home = real(HOME);
  const roots = projectRoots(sessions, recentDirs).filter((r) => !tmps.some((t) => r.startsWith(t)));
  const profiles = discoverProfiles();

  // The repos in each projects folder, and every worktree under them.
  const projects = [];
  for (const root of roots) {
    let names = [];
    try { names = fs.readdirSync(root); } catch { continue; }
    for (const n of names) {
      const dir = path.join(root, n);
      if (!n.startsWith('.') && (exists(path.join(dir, '.git')) || exists(path.join(dir, '.claude')))) projects.push({ name: n, dir });
    }
  }
  const nameOf = namer(projects);
  const encoded = new Map(projects.map((p) => [encode(p.dir), p.name]));
  encoded.set(encode(home), path.basename(home));
  for (const r of roots) encoded.set(encode(r), `${path.basename(r)} folder`);   // sessions started in the folder itself
  const worktreeDirs = projects.map((p) => path.join(p.dir, '.claude', 'worktrees')).filter(isDir);

  // Live work: a running session's folder and its scratchpad are in use.
  const live = new Set(sessions.flatMap((s) => [s.sessionId, s.parkedJobId]).filter(Boolean));
  const liveDirs = sessions.map((s) => s.cwd).filter(Boolean);

  // du, one place at a time: the second look at a tree finds its inodes cached.
  const [tmpTop, scratchAll, homeTop, transcripts, rootsTop, worktrees] = [
    await du(tmps, 1), await du([scratch], 2), MAC() ? await macHome(home) : await du([home], 2),
    await du(profiles.map((p) => path.join(p.dir, 'projects')), 1),
    await du(roots, 2), await du(worktreeDirs, 1),
  ];

  const owners = new Map();
  const owner = (kind, name) => {
    const key = `${kind}:${name}`;
    let o = owners.get(key);
    if (!o) { o = { key, kind, name, bytes: 0, items: [] }; owners.set(key, o); }
    return o;
  };
  const add = (o, item) => { o.bytes += item.bytes; o.items.push(item); };
  // A cache named for a project (~/.cache/my-app-bench) is that project's; the rest are everyone's.
  const cacheOwner = (p) => { const proj = nameOf(path.basename(p)); return proj ? owner('project', proj) : owner('caches', 'Shared caches'); };
  const idleDays = (newest) => (newest ? Math.max(0, (now - newest) / DAY) : null);
  const depthOf = (p, base) => (p === base ? 0 : path.relative(base, p).split(path.sep).length);

  // Claude's scratchpads, by session.
  const projectOfEncoded = (enc) => {
    if (encoded.has(enc)) return encoded.get(enc);
    const wt = enc.split('--claude-worktrees-')[0];
    if (encoded.has(wt)) return encoded.get(wt);
    const p = encodedProject(enc);
    return p ? nameOf(p) ?? p : null;
  };
  for (const e of scratchAll) {
    const d = depthOf(e.path, scratch);
    if (d !== 2) continue;
    const [enc, sid] = path.relative(scratch, e.path).split(path.sep);
    const isSession = /^[0-9a-f-]{36}$/.test(sid);
    const name = (enc.startsWith('-') ? projectOfEncoded(enc) : nameOf(enc)) ?? enc;
    const o = owner('project', name);
    let status = 'temp', at = null;
    if (isSession) {
      at = transcriptAt(profiles, enc, sid);
      status = live.has(sid) ? 'live' : at && now - at < LEFT_SCRATCH_DAYS * DAY ? 'recent' : 'ended';
    }
    add(o, { kind: 'scratchpad', path: e.path, bytes: e.bytes, newest: e.newest, idleDays: idleDays(e.newest), sessionId: isSession ? sid : null,
      status, transcriptAt: at,
      left: isSession ? status === 'ended' : idleDays(e.newest) >= LEFT_TEMP_DAYS });
  }

  // The temp dir's own entries, by name. Small ones add up, so each owner's are summed,
  // idle and in use apart: on 2026-11-13 two projects' tests had left 4,586 folders of a
  // few MB each, 664 MB that no single line was big enough to show.
  const smalls = new Map();
  for (const e of tmpTop) {
    const dir = path.dirname(e.path);
    if (!tmps.includes(dir) || e.path === scratch) continue;
    const base = path.basename(e.path);
    if (CACHES.test(base)) {
      if (e.bytes >= SMALL) add(cacheOwner(e.path), { kind: 'cache', path: e.path, bytes: e.bytes, newest: e.newest, idleDays: idleDays(e.newest) });
      continue;
    }
    const proj = nameOf(base);
    const idle = idleDays(e.newest);
    const left = idle >= LEFT_TEMP_DAYS;
    if (e.bytes >= SMALL) {
      add(proj ? owner('project', proj) : owner('temp', 'Unclaimed temp'),
        { kind: 'temp', path: e.path, bytes: e.bytes, newest: e.newest, idleDays: idle, left });
      continue;
    }
    const key = `${dir}\0${proj ?? ''}\0${left}`;
    const g = smalls.get(key) ?? { dir, proj, left, bytes: 0, count: 0, newest: 0, stems: new Map() };
    g.bytes += e.bytes; g.count++; g.newest = Math.max(g.newest, e.newest ?? 0);
    const stem = `${/^[^-_.]+[-_.]?/.exec(base)?.[0] ?? base}*`;
    g.stems.set(stem, (g.stems.get(stem) ?? 0) + e.bytes);
    smalls.set(key, g);
  }
  for (const g of smalls.values()) {
    if (g.bytes < SMALL) continue;
    const stems = [...g.stems].sort((a, b) => b[1] - a[1]).map(([s]) => s);
    const named = `${stems.slice(0, 3).join(', ')}${stems.length > 3 ? ', …' : ''}`;
    add(g.proj ? owner('project', g.proj) : owner('temp', 'Unclaimed temp'),
      { kind: 'temp', path: `${path.join(g.dir, named)} (${g.count.toLocaleString('en-US')} folders)`, count: g.count,
        bytes: g.bytes, newest: g.newest || null, idleDays: idleDays(g.newest || null), left: g.left });
  }

  // Each repo: its checkout, by its biggest parts; its worktrees, each.
  const wtSize = new Map();
  for (const e of worktrees) {
    const parent = path.dirname(e.path);
    if (path.basename(parent) !== 'worktrees') { wtSize.set(e.path, e.bytes); continue; } // the worktrees folder itself
    const repoDir = path.dirname(path.dirname(parent));
    const proj = projects.find((p) => p.dir === repoDir)?.name ?? path.basename(repoDir);
    const inUse = liveDirs.some((d) => d === e.path || d.startsWith(e.path + path.sep));
    const idle = idleDays(e.newest);
    add(owner('project', proj), { kind: 'worktree', path: e.path, bytes: e.bytes, newest: e.newest, idleDays: idle, live: inUse,
      left: !inUse && idle >= LEFT_WORKTREE_DAYS, repo: repoDir });
  }
  for (const root of roots) {
    const top = rootsTop.filter((e) => path.dirname(e.path) === root);
    for (const e of top) {
      const base = path.basename(e.path);
      const proj = projects.find((p) => p.dir === e.path)?.name;
      if (CACHES.test(base)) { add(owner('caches', 'Shared caches'), { kind: 'cache', path: e.path, bytes: e.bytes, newest: e.newest, idleDays: idleDays(e.newest) }); continue; }
      if (!proj) {
        if (e.bytes < SMALL) continue;
        const named = nameOf(base);
        add(named ? owner('project', named) : owner('home', 'Other folders'),
          { kind: 'folder', path: e.path, bytes: e.bytes, newest: e.newest, idleDays: idleDays(e.newest) });
        continue;
      }
      const wt = wtSize.get(path.join(e.path, '.claude', 'worktrees')) ?? 0;
      const parts = rootsTop.filter((c) => path.dirname(c.path) === e.path)
        .map((c) => ({ name: path.basename(c.path), bytes: c.path === path.join(e.path, '.claude') ? c.bytes - wt : c.bytes }))
        .filter((c) => c.bytes >= SMALL).sort((a, b) => b.bytes - a.bytes).slice(0, 6);
      add(owner('project', proj), { kind: 'repo', path: e.path, bytes: e.bytes - wt, newest: e.newest, parts });
    }
  }

  // Home: its caches, Claude's own folder, the rest by name.
  const claudeDirs = new Set(profiles.map((p) => real(p.dir)));
  for (const e of homeTop) {
    const d = depthOf(e.path, home);
    if (d === 0) continue;
    const rel = path.relative(home, e.path);
    const first = rel.split(path.sep)[0];
    if (roots.some((r) => e.path === r || e.path.startsWith(r + path.sep))) continue;     // a projects folder in home: done above
    if (d === 1 && (first === '.cache' || claudeDirs.has(e.path))) continue;              // split below
    if (d === 2 && first === '.cache') {
      if (e.bytes >= SMALL) add(cacheOwner(e.path), { kind: 'cache', path: e.path, bytes: e.bytes, newest: e.newest, idleDays: idleDays(e.newest) });
      continue;
    }
    if (d === 2 && claudeDirs.has(path.dirname(e.path))) {
      if (path.basename(e.path) === 'projects') continue;                                 // transcripts, by project below
      if (e.bytes >= SMALL) add(owner('claude', 'Claude Code'), { kind: 'claude', path: e.path, bytes: e.bytes, newest: e.newest });
      continue;
    }
    if (d === 2 && first === 'Library') {                                                 // macOS: caches, logs, Xcode's builds
      if (e.bytes >= SMALL) add(owner('caches', 'Shared caches'), { kind: 'cache', path: e.path, bytes: e.bytes, newest: e.newest, idleDays: idleDays(e.newest) });
      continue;
    }
    if (d !== 1 || e.bytes < SMALL) continue;
    if (CACHES.test(first) || rel === '.local') {
      add(owner('caches', 'Shared caches'), { kind: 'cache', path: e.path, bytes: e.bytes, newest: e.newest, idleDays: idleDays(e.newest) });
      continue;
    }
    const proj = nameOf(first);
    add(proj ? owner('project', proj) : owner('home', 'Other folders'),
      { kind: 'folder', path: e.path, bytes: e.bytes, newest: e.newest, idleDays: idleDays(e.newest) });
  }
  for (const e of transcripts) {
    if (path.basename(path.dirname(e.path)) !== 'projects') continue;
    const proj = projectOfEncoded(path.basename(e.path));
    if (e.bytes < SMALL) continue;
    add(proj ? owner('project', proj) : owner('claude', 'Claude Code'),
      { kind: 'transcripts', path: e.path, bytes: e.bytes, newest: e.newest });
  }

  // The disks themselves, and what on each the survey did not reach.
  const disks = new Map();
  const mounts = readMounts();
  const counted = new Map();
  for (const o of owners.values()) for (const it of o.items) {
    const m = mountOf(mounts, it.path);
    counted.set(m, (counted.get(m) ?? 0) + it.bytes);
  }
  for (const p of [...tmps, home, ...roots]) {
    const m = mountOf(mounts, p);
    if (disks.has(m)) continue;
    try {
      const st = fs.statfsSync(m);
      const size = st.blocks * st.bsize, avail = st.bavail * st.bsize, used = size - st.bfree * st.bsize;
      disks.set(m, { mount: m, size, used, avail, counted: counted.get(m) ?? 0 });
    } catch { /* gone */ }
  }

  const list = [...owners.values()].map((o) => {
    o.items.sort((a, b) => b.bytes - a.bytes);
    o.left = o.items.filter((i) => i.left).reduce((a, i) => a + i.bytes, 0);
    return o;
  }).sort((a, b) => b.bytes - a.bytes);
  return { at: now, version: 1, disks: [...disks.values()], owners: list, roots, tmp };
}

// Home on macOS, as du([home], 2) gives it elsewhere, without the folders macOS asks the
// owner before a program may open (it would ask on the survey's behalf, in a dialog), and
// with ~/Library's caches, logs and developer tools, which macOS does not guard.
const MAC_ASKS = new Set(['Desktop', 'Documents', 'Downloads', 'Pictures', 'Movies', 'Music', 'Library', '.Trash']);
const MAC_LIBRARY = ['Caches', 'Logs', 'Developer'];
async function macHome(home) {
  let names = [];
  try { names = fs.readdirSync(home); } catch { return []; }
  return [...await du(names.filter((n) => !MAC_ASKS.has(n)).map((n) => path.join(home, n)), 1),
    ...await du(MAC_LIBRARY.map((n) => path.join(home, 'Library', n)), 0)];
}

/** Mount points, longest first. */
function readMounts() {
  const out = [];
  if (MAC()) {
    // "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)"
    let text = '';
    try { text = execFileSync('mount', [], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: toolEnv() }); } catch { /* none */ }
    for (const line of text.split('\n')) {
      const m = / on (.+) \([^()]*\)$/.exec(line);
      if (m) out.push(m[1]);
    }
    if (!out.length) out.push('/');
  } else {
    try {
      for (const line of fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n')) {
        const f = line.split(' ');
        if (f[4]) out.push(f[4].replace(/\\040/g, ' '));
      }
    } catch { out.push('/'); }
  }
  return out.sort((a, b) => b.length - a.length);
}
// macOS shows the owner's files under / but keeps them on the Data volume: all but the sealed system's own.
const SYSTEM_ONLY = /^\/(?:System(?!\/Volumes\/Data(?:\/|$))|bin|sbin|usr(?!\/local(?:\/|$)))(?:\/|$)/;
const mountOf = (mounts, p) => {
  const m = mounts.find((x) => x === '/' || p === x || p.startsWith(x + '/')) ?? '/';
  return m === '/' && MAC() && mounts.includes('/System/Volumes/Data') && !SYSTEM_ONLY.test(p) ? '/System/Volumes/Data' : m;
};

/* --- history ------------------------------------------------------------------------ */

/** Keep each owner's total once a survey, the last 30 days of them, to see who grows. */
function remember(r) {
  const h = readJson(HISTORY()) ?? [];
  h.push({ at: r.at, owners: Object.fromEntries(r.owners.map((o) => [o.key, o.bytes])),
    disks: Object.fromEntries(r.disks.map((d) => [d.mount, d.used])) });
  const keep = h.filter((x) => x.at >= r.at - 30 * DAY);
  writeJson(HISTORY(), keep);
}

/* --- the view ------------------------------------------------------------------------ */

// Caches nothing ever prunes, and how to empty one: each rebuilds what it needs on its next use.
const GROWS_ONLY_FLAG = 5 * 2 ** 30;
const GROWS_ONLY = [
  { re: /\/node-compile-cache$/, what: 'Node\'s compile cache', why: 'a file for every script node has compiled, and nothing prunes it',
    cmd: (p) => `rm -rf ${p}`, run: (p) => ({ remove: p }), says: 'Node writes it again as scripts are compiled.' },
  { re: /\/\.cache\/uv$/, what: 'uv\'s cache', why: 'every package version uv fetched',
    cmd: () => 'uv cache prune', run: () => ({ argv: ['uv', 'cache', 'prune'] }), tool: 'uv', says: 'uv removes what no environment needs; it fetches anything else again when asked.' },
  { re: /\/\.npm$/, what: 'npm\'s cache', why: 'every package version npm fetched',
    cmd: () => 'npm cache clean --force', run: () => ({ argv: ['npm', 'cache', 'clean', '--force'] }), tool: 'npm', says: 'npm fetches packages again the next time an install needs them.' },
];

// The owner's cleanup tools, where this machine has them.
const coreTool = (name) => CORES.map((c) => path.join(HOME, '.claude', c, 'bin', name)).find((p) => exists(p)) ?? null;
// Looked up, not run: the view is drawn every few seconds, and `npm --version` blocked the
// whole server for a third of a second each time on a busy machine.
const onPath = (name) => SYSTEM_PATH().split(path.delimiter).some((d) => {
  if (!d) return false;
  try { fs.accessSync(path.join(d, name), fs.constants.X_OK); return fs.statSync(path.join(d, name)).isFile(); } catch { return false; }
});
/** A recommendation the dashboard can run: named by what it does, so its id holds while that stays the same. */
const offer = (c) => ({ ...c, id: crypto.createHash('sha1').update(JSON.stringify([c.run, c.cwd ?? null])).digest('hex').slice(0, 12) });

const ITEMS = 8;

/**
 * The last survey for the dashboards: the disks, every owner largest first
 * with its biggest folders, what each left behind, how each grew in about a
 * day, and the commands that clean up safely. Null before the first survey.
 */
export function storageView(now = Date.now()) {
  const r = readJson(FILE());
  if (!r) return canSurvey() ? { at: null, surveying: surveying() } : null;
  const h = readJson(HISTORY()) ?? [];
  const dayAgo = [...h].reverse().find((x) => x.at <= r.at - 20 * 3600e3) ?? null;
  const owners = r.owners.map((o) => ({
    key: o.key, kind: o.kind, name: o.name, bytes: o.bytes, left: o.left,
    grew: dayAgo && dayAgo.owners[o.key] != null ? o.bytes - dayAgo.owners[o.key] : null,
    counts: {
      worktrees: o.items.filter((i) => i.kind === 'worktree').length,
      worktreesLeft: o.items.filter((i) => i.kind === 'worktree' && i.left).length,
      scratchpads: o.items.filter((i) => i.kind === 'scratchpad').length,
      scratchpadsLeft: o.items.filter((i) => i.kind === 'scratchpad' && i.left).length,
      tempLeft: o.items.filter((i) => i.kind === 'temp' && i.left).reduce((a, i) => a + (i.count ?? 1), 0),
    },
    items: o.items.slice(0, ITEMS).map(slim),
    leftovers: o.items.filter((i) => i.left).slice(0, ITEMS).map(slim),
  }));
  const left = owners.filter((o) => o.left >= SMALL / 4).sort((a, b) => b.left - a.left);
  const commands = [];
  const leftScratch = owners.reduce((a, o) => a + o.counts.scratchpadsLeft, 0);
  const sweep = coreTool('tmp-sweep');
  if (sweep && (leftScratch || owners.some((o) => o.leftovers.some((i) => i.kind === 'temp')))) {
    commands.push(offer({ cmd: '~/.claude/claude-core/bin/tmp-sweep', label: 'See what tmp-sweep would delete: ended sessions\' scratchpads and known leaks, idle and unused (add --yes to delete)',
      what: 'Ended sessions\' scratchpads and leaked temp folders, idle and unused', preview: { argv: [sweep] }, run: { argv: [sweep, '--yes'] } }));
  }
  // Caches that only grow: nothing prunes them, and each rebuilds what it needs on the next run.
  for (const o of r.owners) for (const i of o.items) {
    const grow = i.kind === 'cache' && GROWS_ONLY.find((g) => g.re.test(i.path));
    if (!grow || i.bytes < GROWS_ONLY_FLAG || (grow.tool && !onPath(grow.tool))) continue;
    commands.push(offer({ cmd: grow.cmd(i.path), label: `${grow.what}: ${Math.round(i.bytes / 2 ** 30)} GB, ${grow.why}`,
      what: `${grow.what}, ${Math.round(i.bytes / 2 ** 30)} GB at ${i.path.replace(HOME, '~')}. ${grow.says}`, path: i.path, bytes: i.bytes, run: grow.run(i.path) }));
  }
  const wt = coreTool('wt');
  for (const o of owners) {
    if (!wt || !o.counts.worktreesLeft) continue;
    const repo = r.owners.find((x) => x.key === o.key)?.items.find((i) => i.kind === 'worktree')?.repo;
    if (repo) commands.push(offer({ cmd: `cd ${repo} && ~/.claude/claude-core/bin/wt prune`, label: `${o.name}: list its stale worktrees (wt prune --yes removes them)`,
      what: `${o.name}'s worktrees whose branch is merged, or has nothing of its own and is old, with nothing uncommitted`, cwd: repo, preview: { argv: [wt, 'prune'] }, run: { argv: [wt, 'prune', '--yes'] } }));
  }
  return {
    at: r.at, took: r.took ?? null, surveying: surveying(), next: r.at + EVERY,
    disks: r.disks.map((d) => ({ ...d, other: Math.max(0, d.used - d.counted),
      grew: dayAgo?.disks?.[d.mount] != null ? d.used - dayAgo.disks[d.mount] : null })),
    owners, left: left.map((o) => ({ key: o.key, name: o.name, bytes: o.left })),
    leftTotal: left.reduce((a, o) => a + o.left, 0),
    commands: commands.slice(0, 10),
  };
}

function slim(i) {
  const out = { kind: i.kind, path: i.path.replace(HOME, '~'), bytes: i.bytes, idleDays: i.idleDays != null ? Math.round(i.idleDays * 10) / 10 : null };
  if (i.sessionId) out.sessionId = i.sessionId;
  if (i.status) out.status = i.status;
  if (i.live) out.live = true;
  if (i.left) out.left = true;
  if (i.parts) out.parts = i.parts;
  if (i.count) out.count = i.count;
  return out;
}
