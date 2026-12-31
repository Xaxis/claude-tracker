import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { DATA_DIR, HOME, REPO_DIR, ensureDataDir } from './paths.js';
import { APPS, CORES } from './names.js';
import { serviceStatus } from './service.js';
import { KEYS_FILE, acceptedIn, placeOf, readRelease } from './release.js';

/**
 * Keeping the tracker, and claude-core where it is installed, up to date by
 * themselves on each of the owner's machines. The service looks every few
 * minutes whether a checkout is behind its origin's main branch and fast-
 * forwards it. It never touches one with anything of its own in it, nor one
 * where the code is being worked on: pushed from in the last two weeks, with
 * worktrees, or with a session in it.
 *
 * A new version has to prove itself. The tracker's is started and watched by a
 * process of the old one (update-run.js), which goes back to the old commit if
 * it does not answer; claude-core's guard has to refuse and allow what it
 * should. A commit that failed is not tried again; the next one is.
 *
 * Once the version running carries a release key, the tracker goes only to what
 * the owner signed (release.js); what else is on main is said, not installed.
 */

const DAY = 86400e3;
const QUICK = Number(process.env.CLAUDE_TRACKER_UPDATE_TICK);   // ms, for a test
const TICK = QUICK || 60e3, EVERY = QUICK || 10 * 60e3, SOONER = QUICK || 2 * 60e3;
const WORKED_ON = 14 * DAY;
const STATE = path.join(DATA_DIR, 'update.json');
const SETTING = path.join(DATA_DIR, 'update-setting.json');

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
function writeJson(f, d) {
  ensureDataDir();
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(d, null, 2)}\n`);
  fs.renameSync(tmp, f);
}

/** What the version running takes, read as it started: never what is in a version being fetched. */
const RELEASES = acceptedIn(REPO_DIR);

export const updateState = () => readJson(STATE) ?? {};
/** Change what is kept of one checkout ('tracker' or 'core'), beside the rest. */
export function note(which, change) {
  const d = updateState();
  d[which] = { ...d[which], ...change };
  writeJson(STATE, d);
  return d[which];
}

/** claude-core's checkout, by either name, or null where it is not installed. */
export function coreDir() {
  for (const c of CORES) { try { return fs.realpathSync(path.join(HOME, '.claude', c)); } catch { /* the other name */ } }
  return null;
}

/** On where the owner's own claude-core is, or where switched on: anyone else's tracker changes only when they say. */
export const updatesOn = () => readJson(SETTING)?.on ?? !!coreDir();
export function setUpdates(on) { writeJson(SETTING, { on }); }

const run = (cmd, args, { ms = 30_000, input, ...opts } = {}) => new Promise((resolve) => {
  const child = execFile(cmd, args, { encoding: 'utf8', timeout: ms, maxBuffer: 32 * 1024 ** 2, ...opts },
    (err, out, said) => resolve({ ok: !err, code: err ? err.code : 0, out: String(out).trim(), said: String(said).trim() }));
  child.stdin?.on('error', () => {});
  child.stdin?.end(input ?? '');
});
export const git = (dir, ...args) => run('git', ['-C', dir, ...args], { ms: 60_000,
  // Never a question: no terminal is there to answer it.
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o ConnectTimeout=15' } });

/* --- whether a checkout may move ------------------------------------------------ */

/**
 * How a checkout stands to its origin: { behind, to } where it may be moved to
 * `to`; `why` it may not, and `stuck` when only the owner can change that.
 */
export async function lookAt(dir, names, { cwds = [], bad = [], now = Date.now(), release = null } = {}) {
  const signed = !!release && (release.broken || release.keys.length > 0);
  if (release?.broken) return { why: `its ${KEYS_FILE} cannot be read`, stuck: true };
  const top = await git(dir, 'rev-parse', '--show-toplevel', '--absolute-git-dir', '--path-format=absolute', '--git-common-dir');
  const [root, own, common] = top.out.split('\n');
  if (!top.ok || root !== fs.realpathSync(dir)) return { why: 'it is not a git checkout', stuck: true };
  if (own !== common) return { why: 'it is a worktree', stuck: true };
  const url = (await git(dir, 'config', '--get', 'remote.origin.url')).out;
  // As git would reach it, with whatever its settings put in place of the address.
  const known = signed ? release.origins.map(placeOf).includes(placeOf((await git(dir, 'remote', 'get-url', 'origin')).out)) : names.includes(path.basename(url).replace(/\.git\/?$/, ''));
  if (!known) return { why: 'its origin is another repository', stuck: true };

  // Where the code is worked on it moves by hand: seen from what was done here, so there is nothing to remember to set.
  const pushes = (await git(dir, 'log', '-g', '--remotes=origin', '--date=unix', '--format=%gd|%gs')).out.split('\n');
  const pushed = Math.max(0, ...pushes.filter((l) => l.endsWith('|update by push')).map((l) => Number(/@\{(\d+)\}/.exec(l)?.[1] ?? 0) * 1000));
  const trees = (await git(dir, 'worktree', 'list', '--porcelain')).out.split('\n').filter((l) => l.startsWith('worktree ')).slice(1).filter((l) => fs.existsSync(l.slice(9)));
  if (now - pushed < WORKED_ON || trees.length) return { why: `its code is worked on ${trees.length ? 'in worktrees of it' : 'in it'}, so it moves only by hand`, worked: true };

  const set = (await git(dir, 'symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD')).out;
  const main = set ? set.replace(/^origin\//, '') : 'main';
  const got = await git(dir, 'fetch', '-q', 'origin', '--no-tags', `+refs/heads/${main}:refs/remotes/origin/${main}`, ...(signed ? ['+refs/tags/release/*:refs/releases/*'] : []));
  if (!got.ok) return { unreachable: true };
  const count = async (range) => Number((await git(dir, 'rev-list', '--count', range)).out);
  const tip = (await git(dir, 'rev-parse', `refs/remotes/origin/${main}`)).out;
  const from = (await git(dir, 'rev-parse', 'HEAD')).out;
  const behind = await count(`${from}..${tip}`);
  const no = (why, stuck = true, more = {}) => ({ behind, why, stuck, ...more });
  if (!behind) return { behind };
  if ((await git(dir, 'symbolic-ref', '-q', '--short', 'HEAD')).out !== main) return no(`it is not on ${main}`);
  if (await count(`${tip}..${from}`)) return no('it has commits of its own');
  const st = await git(dir, 'status', '--porcelain');
  if (!st.ok || st.out) return no('it has changes of its own');
  const next = signed ? await signedAhead(dir, `${from}..${tip}`, release) : { to: tip };
  if (!next.to) return no(next.why, next.wrong, { unsigned: true });
  const { to } = next;
  if (bad.includes(to)) return no(`${to.slice(0, 7)} did not work there, so it went back; the next version will be tried`);
  if (cwds.some((c) => c === root || c?.startsWith(root + path.sep))) return no('a session is working in it', false);
  return { behind, from, to, ...(signed ? { release: next.n } : {}) };
}

/**
 * The newest release signed by a key this version takes, among the commits
 * ahead, or why there is none. One signed by a key only a later release brings
 * waits for that release; a number already had is never had again.
 */
async function signedAhead(dir, range, { keys, last = 0 }) {
  const ahead = new Set((await git(dir, 'rev-list', range)).out.split('\n'));
  const tags = (await git(dir, 'for-each-ref', 'refs/releases', '--format=%(refname:lstrip=2)%00%(*objectname)%00%(contents)%00%01')).out.split('\x01');
  const found = tags.map((t) => t.trim().split('\0')).filter((t) => ahead.has(t[1]))
    .map(([name, commit, text]) => ({ name, commit, is: readRelease(text, keys) }));
  const right = found.filter((r) => r.is?.signed && r.is.commit === r.commit && String(r.is.n) === r.name).sort((a, b) => b.is.n - a.is.n)[0];
  if (right && right.is.n > last) return { to: right.commit, n: right.is.n };
  if (right) return { wrong: true, why: `release ${right.is.n} is not newer than release ${last}, which it has had` };
  if (found.length) return { wrong: true, why: `release ${found.map((r) => r.name).join(', ')} is not signed by a key this version takes` };
  return { wrong: false, why: `${ahead.size} newer commit${ahead.size === 1 ? ' is' : 's are'} not in a signed release` };
}

/* --- moving one ------------------------------------------------------------------- */

/** Back to where it was, unless someone has moved or changed it since. */
export async function goBack(dir, from, to) {
  if ((await git(dir, 'rev-parse', 'HEAD')).out !== to) return false;
  return (await git(dir, 'reset', '-q', '--keep', from)).ok;
}

const failed = (which, from, to, why) => {
  return note(which, { behind: null, why: `${to.slice(0, 7)} did not work there, so it went back; the next version will be tried`, stuck: true,
    last: { from, to, at: Date.now(), ok: false, error: why }, bad: [...(updateState()[which]?.bad ?? []), to].slice(-20) });
};
export const outcome = {
  worked: (which, from, to, release) => note(which, { behind: 0, why: null, stuck: false, ...(release ? { release } : {}), last: { from, to, at: Date.now(), ok: true } }),
  failed,
};

/** claude-core: move it, install it, and see its guard refuse what it must and nothing else. */
export async function updateCore(dir, { from, to }) {
  const install = async () => {
    const r = await run(path.join(dir, 'install.sh'), [], { ms: 120_000, cwd: dir });
    return r.ok ? null : `install.sh: ${(r.said || r.out).split('\n').pop()}`;
  };
  const guard = async (command, want) => {
    const r = await run('/usr/bin/python3', [path.join(dir, 'hooks', 'guard-bash.py')], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: '/' }) });
    return r.code === want ? null : `its guard answered \`${command}\` with ${r.code}, not ${want}`;
  };
  const moved = await git(dir, 'merge', '-q', '--ff-only', to);
  if (!moved.ok) return note('core', { last: null, why: `git would not move it: ${moved.said.split('\n')[0]}`, stuck: true });
  const why = await install() ?? await guard('git stash', 2) ?? await guard('true', 0);
  if (!why) return outcome.worked('core', from, to);
  if (await goBack(dir, from, to)) await install();
  return failed('core', from, to, why);
}

/* --- in the service ------------------------------------------------------------------ */

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const proving = () => { const p = updateState().tracker?.proving; return !!p && alive(p); };

/**
 * Look now and then, and update what may be. `cwds` are the folders of the
 * sessions running here, `idle` whether nothing is under way that a restart
 * would cut short, `serial` the tracker's queue of writes, and `newer` whether
 * a synced machine runs a newer tracker, which is worth a look at once.
 */
export function startUpdates({ port, cwds, idle, serial, newer, log = console.error }) {
  let busy = false, checked = 0;

  async function one(which, dir, names) {
    const was = updateState()[which] ?? {};
    const at = await lookAt(dir, names, { cwds: cwds(), bad: was.bad, release: which === 'tracker' ? { ...RELEASES, last: was.release } : null });
    if (at.unreachable) {
      const since = was.unreachable ?? Date.now();
      note(which, { unreachable: since, ...(Date.now() - since > DAY ? { why: 'its origin has not been reached for a day', stuck: true } : {}) });
      return null;
    }
    note(which, { checkedAt: Date.now(), unreachable: null, behind: at.behind ?? null, why: at.why ?? null, stuck: !!at.stuck, unsigned: !!at.unsigned });
    return at.to ? at : null;
  }

  async function check() {
    const core = coreDir();
    if (core) {
      const go = await one('core', core, CORES);
      if (go) { const r = await updateCore(core, go); log(`claude-core: ${r?.last?.ok ? `updated to ${go.to.slice(0, 7)}` : 'update failed, went back'}`); }
    }
    const go = await one('tracker', REPO_DIR, APPS);
    if (!go) return;
    // Something has to start it again: the login service does, when this is what it started.
    if (serviceStatus().pid !== process.pid) return void note('tracker', { why: 'it was not started by `claude-tracker service install`', stuck: true });
    await serial(async () => {
      if (!idle()) return checked = 0;   // looked at again in a minute
      const out = fs.openSync(path.join(DATA_DIR, 'service.log'), 'a');
      const child = spawn(process.execPath, [path.join(REPO_DIR, 'src', 'update-run.js'), JSON.stringify({ dir: REPO_DIR, port, pid: process.pid, ...go })],
        { detached: true, stdio: ['ignore', out, out], cwd: HOME });
      fs.closeSync(out);
      child.unref();
      if (child.pid) note('tracker', { proving: child.pid });
      // It stops this process. No write starts meanwhile; if it could not move the checkout, go on.
      await new Promise((r) => { child.on('error', r); child.on('exit', r); setTimeout(r, 60_000); });
    });
  }

  const timer = setInterval(async () => {
    if (busy || !updatesOn() || proving()) return;
    if (Date.now() - checked < (newer() ? SOONER : EVERY)) return;
    busy = true;
    checked = Date.now();
    try { await check(); } catch (err) { log(`updates: ${err.message}`); } finally { busy = false; }
  }, TICK);
  timer.unref();
  return () => clearInterval(timer);
}

/* --- what is said of it ---------------------------------------------------------------- */

/** This machine's, for its own dashboards and the machines it syncs with. */
export function updateSummary() {
  const d = updateState();
  const of = (x) => (x ? { behind: x.behind ?? null, why: x.why ?? null, stuck: !!x.stuck, last: x.last ?? null, ...(x.unsigned ? { unsigned: true } : {}) } : null);
  return { on: updatesOn(), tracker: of(d.tracker), core: of(d.core) };
}

/**
 * What to tell the owner of a machine's versions, or null: `name` is null for
 * this machine, `version` how its tracker compares with the one asking, `up`
 * its updateSummary, undefined from a tracker that has none.
 */
export function updateNote(name, version, up) {
  const by = 'git pull in its claude-tracker checkout, then claude-tracker service install';
  const on = name ?? 'this machine';
  if (version === 'older') {
    const lead = name ? `${name} runs an older claude-tracker` : 'This machine runs an older claude-tracker than another';
    if (!up) return `${lead}, so it shows no session detail. On ${on}, once: ${by}. After that it updates itself.`;
    if (!up.on) return `${lead}, and updating itself is off there: \`claude-tracker update on\` there.`;
    return up.tracker?.why ? `${lead} and does not update: ${up.tracker.why}.` : `${lead}. It updates itself within minutes.`;
  }
  if (up?.on && up.tracker?.unsigned && up.tracker.stuck) return `A newer claude-tracker is not installed on ${on}: ${up.tracker.why}.`;
  if (up?.on && up.core?.stuck) return `claude-core on ${on} does not update: ${up.core.why}.`;
  return null;
}
