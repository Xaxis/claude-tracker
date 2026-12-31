import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { gitTop, projectOf } from './machine.js';
import { landingsOf, reposOf } from './landing.js';
import { privateDb } from './paths.js';

/**
 * One pass over the transcripts for the outcome log (outcomes.js), run as a
 * child of its own: what was asked, on which provider and model, the commits
 * made for it and when they landed. Everything it writes is in outcomes.db;
 * the tracker's own index is only read.
 *
 * Transcripts run to a gigabyte and mostly hold tool output, so a line is
 * decoded only when a byte search says it can matter, and each file is read on
 * from where the last pass stopped.
 */

const DAY = 86400e3;
export const DAYS = 14;
const CHUNK = 8 << 20;
const LINE_MAX = 32 << 20;               // a longer line holds nothing asked or done
const PENDING_MAX = 2 * 3600e3;          // a command this long without a result has none coming
const OPEN_MS = 30 * 60e3;
const MOST = { roles: 20, commits: 100, checks: 30, fixes: 20 };   // what Overlook keeps of one outcome: the newest
const N = Object.fromEntries(Object.entries({
  human: '"kind":"human"', bash: '"name":"Bash"', edit: '"name":"Edit"', write: '"name":"Write"', multi: '"name":"MultiEdit"',
  notebook: '"name":"NotebookEdit"', result: '"tool_use_id":"', origin: '"origin":{', prompt: '"promptId":"',
}).map(([k, v]) => [k, Buffer.from(v)]));

export function openStore(file) {
  const d = new DatabaseSync(privateDb(file));
  d.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, ino INTEGER, offset INTEGER NOT NULL, state TEXT);
    CREATE TABLE IF NOT EXISTS asks (id TEXT PRIMARY KEY, session TEXT, at INTEGER, by TEXT, title TEXT, cwd TEXT, edited INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS asks_session ON asks(session, at);
    CREATE TABLE IF NOT EXISTS turns (prompt TEXT PRIMARY KEY, ask TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS efforts (session TEXT, at INTEGER, model TEXT, effort TEXT, PRIMARY KEY (session, at, model));
    CREATE TABLE IF NOT EXISTS checks (id TEXT PRIMARY KEY, ask TEXT, cmd TEXT, ok INTEGER, at INTEGER);
    CREATE INDEX IF NOT EXISTS checks_ask ON checks(ask, at);
    CREATE TABLE IF NOT EXISTS calls (id TEXT PRIMARY KEY, session TEXT, ask TEXT, start INTEGER, end INTEGER, repos TEXT NOT NULL DEFAULT '[]');
    CREATE INDEX IF NOT EXISTS calls_end ON calls(end);
    CREATE TABLE IF NOT EXISTS todo (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS commits (repo TEXT, same TEXT, sha TEXT, ask TEXT, session TEXT, at INTEGER, undoes TEXT, sure INTEGER, PRIMARY KEY (repo, same));
    CREATE INDEX IF NOT EXISTS commits_ask ON commits(ask, at);
    CREATE TABLE IF NOT EXISTS outcomes (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, rev INTEGER NOT NULL, asked INTEGER, doc TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS outcomes_seq ON outcomes(seq);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    INSERT OR IGNORE INTO meta VALUES ('epoch', lower(hex(randomblob(4))));`);
  return d;
}

/* --- what a command does ------------------------------------------------------ */

/** A command without its heredocs' bodies, which are text to it. */
const bare = (cmd) => cmd.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|$)/g, ' $3 ');
const unquoted = (cmd) => bare(cmd).replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, 'Q');
const GIT_COMMIT = /(?:\bgit\b(?:\s+(?:-[cC]\s*\S+|--?[\w-]+(?:=\S+)?))*|\$\{?\w+\}?)\s+(?:commit|cherry-pick|revert|am)\b(?!-)/g;

/** How many commits a command says it makes. */
export const commitsIn = (cmd) => (cmd.includes('git') ? (unquoted(cmd).match(GIT_COMMIT) ?? []).length : 0);

/** The directories a command works in: where it starts, and each `cd` and `git -C` it spells out. */
export function dirsIn(cmd, cwd) {
  const out = [cwd];
  const vars = {};
  let at = cwd;
  for (const m of bare(cmd).matchAll(/(?:^|[\s;&|(])(?:(\w+)=|cd\s+|-C\s+)("[^"\n]*"|'[^'\n]*'|[^\s;&|)]+)/g)) {
    let d = m[2].replace(/^["']|["']$/g, '').replace(/^~(?=\/|$)/, os.homedir()).replace(/\$\{?(\w+)\}?/g, (all, v) => vars[v] ?? (v === 'HOME' ? os.homedir() : all));
    if (m[1]) { vars[m[1]] = d; continue; }
    if (d.includes('$') || !at) continue;
    d = path.resolve(at, d);
    if (/cd\s+["'~$./\w-]/.test(m[0])) at = d;
    out.push(d);
  }
  return [...new Set(out.filter(Boolean))];
}

const RUNNER = String.raw`(?:heavy\s+|timeout\s+(?:-\S+\s+\S+\s+)?\d+\w?\s+|time\s+|nice\s+(?:-n\s*\d+\s+)?|npx\s+|(?:pnpm|yarn)\s+(?:exec\s+|dlx\s+)|bunx\s+|uv\s+run\s+|\w+=\S*\s+|\S*\/bin\/heavy\s+)*`;
const CHECK = new RegExp(String.raw`(?:^|[;&|\n(]\s*)${RUNNER}((?:(?:pnpm|npm|yarn|bun)\s+(?:-\w+\s+)*(?:run\s+)?(?:test|typecheck|type-check|lint|check|build|e2e)(?::[\w:-]+)?`
  + String.raw`|node\s+--test|python3?\s+(?:-\w\s+)*-m\s+(?:unittest|pytest)|pytest|vitest(?:\s+run)?|jest|tsc|eslint|biome\s+check|ruff\s+check|mypy|pyright|playwright\s+test`
  + String.raw`|cargo\s+(?:test|clippy|check)|go\s+(?:test|vet)|make\s+(?:test|check|lint)))(?![\w./-])`, 'g');

/**
 * The checks a command runs, by name only: never its arguments. `told` is what
 * the command's own end says of one: 'both' when it is the last thing in it,
 * 'pass' when only `&&` follows, as a failure may then be a later step's, and
 * null after a `;`, a `|` or a `||`, which hide it.
 */
export function checksIn(cmd) {
  const c = unquoted(cmd);
  const found = [...c.matchAll(CHECK)];
  return found.map((m) => {
    const rest = c.slice(m.index + m[0].length).trim().replace(/\d?>&\d|&>>?/g, '');
    return { cmd: m[1].replace(/\s+/g, ' '), told: /[;|\n)]|(?<!&)&(?!&)/.test(rest) ? null : rest.includes('&&') ? 'pass' : 'both' };
  });
}

const FAILED = /(?:^|\s)(?:[1-9]\d* (?:failed|failing|failures?|errors?)\b|FAILED\b|(?:ℹ|#) fail [1-9]|Found [1-9]\d* errors?\b|error TS\d+)/m;
const PASSED = /(?:^|\s)(?:[1-9]\d* (?:passed|passing)\b|(?:ℹ|#) fail 0\b|Found 0 errors\b|Ran [1-9]\d* tests? in [\s\S]{0,40}\bOK\b)/m;

/** Whether a check passed: from how its command ended or, when it is the only one there, the runner's own count in what was printed. */
export function resultOf(check, only, failed, said) {
  if (check.told === 'both') return failed ? 0 : 1;
  if (check.told === 'pass' && !failed) return 1;
  if (!only) return null;
  const s = said.replace(/\x1b\[[\d;]*m/g, '');
  return FAILED.test(s) ? 0 : PASSED.test(s) ? 1 : null;
}

const NUDGE = /^(?:(?:ok(?:ay)?|yes|yep|yeah|sure|please|go|go ahead|do it|keep going|keep working|continue|proceed|resume|carry on|and|then|thanks|thank you|great|good|perfect|nice)[\s,.!]*)+$/i;

/** A short name for an ask: the start of its first line, with nothing that looks like a key or a token. */
export function titleOf(text) {
  const line = text.replace(/<pasted_content[\s\S]*?(?:<\/pasted_content[^>]*>|$)/g, ' ').replace(/<[^>\n]{1,80}>/g, ' ').trim().split('\n')[0] ?? '';
  const t = line.replace(/\b(\w*(?:key|token|secret|passw(?:or)?d|pwd)\w*\s*(?:[=:]|is)\s*)\S+/gi, '$1…').replace(/[^\s/]{24,}/g, '…').replace(/\s+/g, ' ').trim();
  return t.length > 80 ? `${t.slice(0, 79).trimEnd()}…` : t || null;
}

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '');

/* --- reading Claude Code's transcripts ------------------------------------------ */

/** Every transcript of a profile changed since `since`: a session's own, and those of its subagents under it. */
export function transcripts(profile, since) {
  const out = [];
  const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
  const add = (file, session) => {
    try { const st = fs.statSync(file); if (st.mtimeMs >= since) out.push({ file, session, size: st.size, ino: st.ino, mtime: st.mtimeMs }); } catch { /* gone */ }
  };
  const root = path.join(profile, 'projects');
  for (const p of ls(root)) {
    if (!p.isDirectory()) continue;
    const dir = path.join(root, p.name);
    for (const e of ls(dir)) {
      if (e.isFile() && e.name.endsWith('.jsonl')) add(path.join(dir, e.name), null);
      else if (e.isDirectory()) {
        const sub = path.join(dir, e.name, 'subagents');
        for (const f of ls(sub)) if (f.isFile() && f.name.endsWith('.jsonl')) add(path.join(sub, f.name), e.name);
      }
    }
  }
  return out;
}

/** Lines of `file` from `from` that hold one of `wanted()`, each with where it starts; returns where the last whole line ended. */
function eachLine(file, from, end, wanted, onLine) {
  const fd = fs.openSync(file, 'r');
  try {
    let pos = from, done = from, carry = Buffer.alloc(0), skipping = false;
    while (pos < end) {
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK, end - pos));
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
      if (!n) break;
      pos += n;
      let buf = chunk.subarray(0, n);
      if (skipping) {
        const nl = buf.indexOf(10);
        if (nl < 0) { done = pos; continue; }
        buf = buf.subarray(nl + 1);
        skipping = false;
        done = pos - buf.length;
      }
      if (carry.length) buf = Buffer.concat([carry, buf]);
      const base = pos - buf.length;
      const last = buf.lastIndexOf(10);
      const whole = last < 0 ? null : buf.subarray(0, last + 1);
      if (whole) {
        const next = new Map();            // where each needle is next: a rare one is not looked for again at every line
        for (let at = 0; at < whole.length;) {
          let hit = Infinity;
          for (const w of wanted()) {
            let i = next.get(w);
            if (i === undefined || i < at) { i = whole.indexOf(w, at); next.set(w, i = i < 0 ? Infinity : i); }
            if (i < hit) hit = i;
          }
          if (hit === Infinity) break;
          const start = whole.lastIndexOf(10, hit) + 1;
          const stop = whole.indexOf(10, hit);
          onLine(whole.subarray(start, stop), base + start);
          at = stop + 1;
        }
        done = base + last + 1;
      }
      carry = Buffer.from(last < 0 ? buf : buf.subarray(last + 1));
      if (carry.length > LINE_MAX) { carry = Buffer.alloc(0); skipping = true; done = pos; }
    }
    return done;
  } finally { fs.closeSync(fd); }
}

const EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const inTemp = (f) => typeof f !== 'string' || [os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders'].some((t) => f.startsWith(`${t}/`));

/**
 * Read one transcript on. What it finds goes to the store at once, each thing
 * under its own id, so a stretch read twice says nothing twice. A command
 * still running when the file ends is read again from there next time.
 * The commands that may have made commits are left in `todo`, for git to be asked.
 */
function readTranscript(store, q, t, end, { since, director }) {
  const row = q.file.get(t.file);
  const same = row && row.ino === t.ino && row.offset <= t.size;
  const state = same ? JSON.parse(row.state ?? '{}') : {};
  const from = same ? row.offset : 0;
  if (from >= t.size) return { to: from };
  const session = { id: t.session ?? path.basename(t.file, '.jsonl') };
  const pending = new Map();
  let ask = state.ask ?? null, now = state.at ?? 0;
  const mine = () => ask ?? (t.session ? null : q.lastAsk.get(session.id, now)?.id ?? null);

  const onLine = (buf, offset) => {
    if (buf.subarray(0, 200).includes('api-request-blob')) return;
    const has = (n) => buf.includes(n);
    const human = !t.session && has(N.human), turn = has(t.session ? N.prompt : N.origin);
    const tool = has(N.bash) || has(N.edit) || has(N.write) || has(N.multi) || has(N.notebook);
    const answers = pending.size && has(N.result) && [...pending.keys()].some((id) => buf.includes(id));
    if (!human && !turn && !tool && !answers) return;
    let j;
    try { j = JSON.parse(buf.toString('utf8')); } catch { return; }
    const at = Date.parse(j.timestamp);
    if (!(at >= since)) return;
    now = at;
    if (j.type === 'user') {
      const c = j.message?.content;
      if (t.session && j.promptId) ask = q.turn.get(j.promptId)?.ask ?? ask;
      else if (!t.session && j.origin?.kind) {
        const text = textOf(c).trim();
        if (j.origin.kind === 'human' && !j.isMeta && !j.isSidechain && !j.isCompactSummary && text && !/^<(?:command|local-command)-/.test(text)) {
          // "Keep going" goes on with what was asked before it.
          if (!(NUDGE.test(text) && mine())) {
            ask = j.uuid;
            q.ask.run(ask, session.id, at, director(t.file, session.id, at), titleOf(text), j.cwd ?? null);
          }
        }
        if (j.promptId && mine()) q.setTurn.run(j.promptId, mine());
      }
      for (const b of Array.isArray(c) ? c : []) {
        const p = b?.type === 'tool_result' ? pending.get(b.tool_use_id) : null;
        if (!p) continue;
        pending.delete(b.tool_use_id);
        for (const [i, k] of p.checks.entries()) {
          q.check.run(`${b.tool_use_id}:${i}`, p.ask, k.cmd, p.background ? null : resultOf(k, p.checks.length === 1, !!b.is_error, textOf(b.content)), at);
        }
        if (p.commits) {
          if (p.ask && !p.background) {
            q.todo.run(b.tool_use_id, JSON.stringify({ session: session.id, ask: p.ask, start: p.at, end: at, n: p.commits, cmd: p.cmd, repos: p.repos, ...idsIn(textOf(b.content)) }));
          }
          q.call.run(b.tool_use_id, session.id, p.ask, p.at, at, JSON.stringify(p.repos));
        }
      }
      return;
    }
    if (j.type !== 'assistant' || !Array.isArray(j.message?.content)) return;
    if (typeof j.effort === 'string' && j.message.model) q.effort.run(session.id, at, j.message.model, j.effort);
    for (const b of j.message.content) {
      if (b?.type !== 'tool_use') continue;
      if (EDITS.has(b.name) && mine() && !inTemp(b.input?.file_path ?? b.input?.notebook_path)) q.edited.run(mine());
      const cmd = b.name === 'Bash' ? b.input?.command : null;
      if (typeof cmd !== 'string') continue;
      const commits = commitsIn(cmd), checks = checksIn(cmd);
      const repos = commits ? [...new Set(dirsIn(cmd, j.cwd).map(gitTop).filter(Boolean))] : [];
      if (commits) q.call.run(b.id, session.id, mine(), at, at + PENDING_MAX, JSON.stringify(repos));   // until its end is read
      if (commits || checks.length) pending.set(b.id, { ask: mine(), at, offset, cmd, commits, checks, repos, background: !!b.input.run_in_background, was: { ask, at: now } });
    }
  };
  // A subagent's lines name the prompt it works for.
  const base = [...(t.session ? [N.prompt] : [N.human, N.origin]), N.bash, N.edit, N.write, N.multi, N.notebook];
  const withResults = [...base, N.result];
  store.exec('BEGIN');
  let to = from;
  try {
    to = eachLine(t.file, from, end, () => (pending.size ? withResults : base), onLine);
    const more = to < t.size && to > from;   // stopped by the budget, not the end
    const late = [...pending.values()].filter((p) => (more ? p.offset > from : Date.now() - p.at < PENDING_MAX)).sort((a, b) => a.offset - b.offset)[0];
    q.setFile.run(t.file, t.ino, late ? late.offset : to, JSON.stringify(late ? late.was : { ask, at: now }));
    store.exec('COMMIT');
  } catch (err) { store.exec('ROLLBACK'); throw err; }
  return { to };
}

/* --- git's side --------------------------------------------------------------- */

const git = (dir, ...a) => { try { return execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', timeout: 60e3, maxBuffer: 512 << 20, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };

/** What stays the same when a commit is rebased or amended without a new message: its author, author time and subject. */
const sameKey = (authored, name, subject) => `${authored}|${name}|${subject}`;

/** Every commit made in a repository since `since`, on any branch or in any reflog: no merges. */
function commitsOf(top, since) {
  const out = new Map();
  const list = (...which) => git(top, 'log', ...which, '--all', '--no-merges', `--since=${Math.floor(since / 1000)}`, '--format=%x1e%H%x1f%ct%x1f%at%x1f%an%x1f%s%x1f%b').split('\x1e');
  // `--reflog` would walk everything ever rebased away: 40 s in one repository, where `-g` takes one.
  for (const r of [...list(), ...list('-g')]) {
    const [sha, ct, at, an, subject, body] = r.split('\x1f');
    if (subject === undefined) continue;
    const undoes = [...(body ?? '').matchAll(/(?:This reverts commit|^Fixes:?) ([0-9a-f]{7,40})\b/gm)].map((m) => m[1]);
    out.set(sha, { sha, repo: top, at: ct * 1000, authored: at * 1000, same: sameKey(at, an, subject), subject, undoes });
  }
  return [...out.values()];
}

const flat = (s) => s.replace(/\\(["'`$\\])/g, '$1').replace(/\s+/g, ' ');

/** The commit ids in what a command printed; `own` are those git's own "[main 1a2b3c4] subject" gave. */
const idsIn = (said) => ({ ids: [...new Set(said.match(/\b[0-9a-f]{7,40}\b/g) ?? [])].slice(0, 500),
  own: [...said.matchAll(/^\[[^\]\n]* ([0-9a-f]{7,40})\] /gm)].map((m) => m[1]) });

export const TOLD = 3, SHOWN = 2, ALONE = 1;

/**
 * The commits one command made, and how surely: git has them, made and written
 * while it ran (or taken over by its --amend or cherry-pick), and
 *   TOLD   git printed "[branch id]" for it, or its message is in the command;
 *   SHOWN  its id was printed, as `git log` after `commit -q` does. That can
 *          show another session's too, so it counts only up to as many as the
 *          command makes, unless no one else was committing there;
 *   ALONE  neither (`commit -q -F file`): only in a repository the command
 *          names, with no more made there than it makes and no one else
 *          committing meanwhile.
 */
export function madeBy(call, commits, alone) {
  const from = Math.floor(call.start / 1000) * 1000 - 1000, to = call.end + 1000;
  const takes = /--amend|cherry-pick|\bam\b|--reuse-message/.test(unquoted(call.cmd));
  const during = commits.filter((c) => c.at >= from && c.at <= to && (takes || (c.authored >= from && c.authored <= to)));
  if (!during.length) return { sure: TOLD, made: [] };
  const said = flat(call.cmd);
  const is = (ids) => (c) => ids.some((i) => c.sha.startsWith(i));
  const told = during.filter((c) => is(call.own)(c) || (c.subject.length >= 12 && said.includes(flat(c.subject))));
  if (told.length) return { sure: TOLD, made: told };
  const shown = during.filter(is(call.ids));
  if (shown.length && (shown.length <= call.n || alone(call))) return { sure: SHOWN, made: shown };
  const here = during.filter((c) => call.repos.includes(c.repo));
  return { sure: ALONE, made: here.length && here.length <= call.n && alone(call) ? here : [] };
}

const remoteOf = (top) => {
  const m = /[:/]([^/:\s]+\/[^/\s]+?)(?:\.git)?\/?\s*$/.exec(git(top, 'config', '--get', 'remote.origin.url'));
  return m && !/^(?:\/|\.|file:)/.test(git(top, 'config', '--get', 'remote.origin.url')) ? m[1] : null;
};

/* --- putting it together -------------------------------------------------------- */

/** One pass. `input`: { store, index, profiles, machine, directorProfiles, dirs, budget }. Returns what it did. */
export function pass(input, now = Date.now()) {
  const since = now - DAYS * DAY;
  const store = openStore(input.store);
  const index = new DatabaseSync(input.index, { readOnly: true });
  index.exec('PRAGMA busy_timeout = 5000');
  const q = {
    file: store.prepare('SELECT ino, offset, state FROM files WHERE path = ?'),
    setFile: store.prepare('INSERT OR REPLACE INTO files VALUES (?, ?, ?, ?)'),
    ask: store.prepare('INSERT OR IGNORE INTO asks (id, session, at, by, title, cwd) VALUES (?, ?, ?, ?, ?, ?)'),
    lastAsk: store.prepare('SELECT id FROM asks WHERE session = ? AND at <= ? ORDER BY at DESC LIMIT 1'),
    edited: store.prepare('UPDATE asks SET edited = 1 WHERE id = ?'),
    turn: store.prepare('SELECT ask FROM turns WHERE prompt = ?'),
    setTurn: store.prepare('INSERT OR REPLACE INTO turns VALUES (?, ?)'),
    effort: store.prepare('INSERT OR IGNORE INTO efforts VALUES (?, ?, ?, ?)'),
    check: store.prepare('INSERT OR REPLACE INTO checks VALUES (?, ?, ?, ?, ?)'),
    call: store.prepare('INSERT OR REPLACE INTO calls VALUES (?, ?, ?, ?, ?, ?)'),
    others: store.prepare('SELECT repos FROM calls WHERE session != ? AND end >= ? AND start <= ?'),
    todo: store.prepare('INSERT OR REPLACE INTO todo VALUES (?, ?)'),
    done: store.prepare('DELETE FROM todo WHERE id = ?'),
    // One row for each change, whatever ids its rebases gave it, held by whoever's making of it is best shown.
    link: store.prepare(`INSERT INTO commits VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET
      sha = excluded.sha, ask = excluded.ask, session = excluded.session, at = excluded.at, undoes = excluded.undoes, sure = excluded.sure WHERE excluded.sure > sure`),
  };
  const owned = new Map(index.prepare('SELECT session_id, since, how FROM director_sessions').all().map((r) => [r.session_id, r]));
  const theirs = input.directorProfiles ?? [];
  const director = (file, id, at) => {
    if (theirs.some((d) => file.startsWith(`${d}/`))) return 'director';
    const o = owned.get(id);
    // Handed over, either may have typed it: not known. Before that, the owner's.
    return !o || at < o.since ? 'owner' : o.how === 'started' ? 'director' : null;
  };

  // Sessions before their subagents, whose turns theirs name; the newest first, so today is there before last week.
  const files = [...new Map(input.profiles.flatMap((p) => transcripts(p, since)).map((t) => [`${t.ino}`, t])).values()]
    .sort((a, b) => !!a.session - !!b.session || b.mtime - a.mtime);
  let left = input.budget ?? Infinity, behind = 0, read = 0;
  for (const t of files) {
    const known = q.file.get(t.file);
    const from = known && known.ino === t.ino && known.offset <= t.size ? known.offset : 0;
    if (left <= 0) { behind += t.size - from; continue; }
    try {
      const end = Math.min(t.size, from + left);
      const r = readTranscript(store, q, t, end, { since, director });
      left -= end - from; read += r.to - from;
      if (end < t.size) behind += t.size - r.to;
    } catch { /* gone or unreadable: tried again next time */ }
  }

  const tops = reposOf(input.dirs);
  const calls = store.prepare('SELECT id, doc FROM todo').all().map((r) => ({ id: r.id, ...JSON.parse(r.doc) }));
  const first = Math.min(...calls.map((c) => c.start));
  const all = calls.length ? tops.flatMap((t) => commitsOf(t, first - 60e3)) : [];
  // Another session committing meanwhile, there or in a folder since gone, leaves whose it is unknown.
  const alone = (c) => q.others.all(c.session, c.start, c.end).every((o) => { const r = JSON.parse(o.repos); return r.length && !r.some((x) => c.repos.includes(x)); });
  store.exec('BEGIN');
  for (const c of calls) {
    const { sure, made } = madeBy(c, all, alone);
    // While transcripts are still unread, who else was committing then is not known.
    if (behind && sure < TOLD) continue;
    for (const m of made) q.link.run(m.repo, m.same, m.sha, c.ask, c.session, m.at, JSON.stringify(m.undoes), sure);
    q.done.run(c.id);
  }
  store.exec('COMMIT');

  // Where each landed: the commit itself, or the copy of it a rebase made.
  const linked = store.prepare('SELECT sha, ask, same, repo, undoes FROM commits').all();
  const landed = new Map(), bySame = new Map(), copies = [], byTime = new Map();
  const timeKey = (repo, same) => `${repo}|${same.split('|', 2).join('|')}`;
  for (const top of new Set(linked.map((c) => c.repo))) {
    for (const l of landingsOf(top, since)?.commits ?? []) {
      landed.set(l.sha, { sha: l.sha, at: l.landed });
      bySame.set(`${top}|${l.same}`, { sha: l.sha, at: l.landed });
      const k = timeKey(top, l.same);
      byTime.set(k, byTime.has(k) ? null : { sha: l.sha, at: l.landed });   // reworded, if it is the only one of that second
      copies.push({ sha: l.sha, same: l.same, repo: top });
    }
  }
  // A repository's first push has nothing before it, so landingsOf cannot tell it from a clone; its reflog can.
  const firsts = new Map();
  const firstPush = (c) => {
    if (!firsts.has(c.repo)) {
      const [ref] = git(c.repo, 'symbolic-ref', '-q', 'refs/remotes/origin/HEAD').trim().split('\n').filter(Boolean).concat('refs/remotes/origin/main');
      const [sha, when, why] = (git(c.repo, 'log', '-g', '--date=unix', '--format=%H%x1f%gd%x1f%gs', ref, '--').trim().split('\n').pop() ?? '').split('\x1f');
      firsts.set(c.repo, why === 'update by push' ? { at: Number(/\{(\d+)\}/.exec(when)[1]) * 1000, held: new Set(git(c.repo, 'rev-list', sha).split('\n')) } : null);
    }
    const f = firsts.get(c.repo);
    return f?.held.has(c.sha) ? { sha: c.sha, at: f.at } : null;
  };
  const askOf = (id) => {
    const c = linked.find((x) => x.sha.startsWith(id));
    if (c) return c.ask;
    const copy = copies.find((x) => x.sha.startsWith(id));   // the landed copy of one a session made
    return copy ? linked.find((x) => x.same === copy.same && x.repo === copy.repo)?.ask ?? null : null;
  };
  const undoes = new Map(linked.map((c) => [c.sha, JSON.parse(c.undoes)]));
  const remotes = new Map();
  const remote = (top) => { if (!remotes.has(top)) remotes.set(top, remoteOf(top)); return remotes.get(top); };

  const get = {
    commits: store.prepare('SELECT sha, repo, session, at, same FROM commits WHERE ask = ? ORDER BY at'),
    checks: store.prepare(`SELECT cmd, ok, at FROM checks WHERE ask = ? ORDER BY at DESC LIMIT ${MOST.checks}`),
    next: store.prepare('SELECT MIN(at) at FROM asks WHERE session = ? AND at > ?'),
    effort: store.prepare('SELECT DISTINCT effort FROM efforts WHERE session = ? AND model = ? AND at >= ? AND at < ?'),
    roles: index.prepare(`SELECT e.model, e.account_uuid acct, a.email, e.is_sidechain sub, MIN(e.ts) first, MAX(e.ts) last, SUM(e.cost_usd) cost
      FROM events e LEFT JOIN accounts a ON a.account_uuid = e.account_uuid
      WHERE e.session_id = ? AND e.ts >= ? AND e.ts < ? AND e.model IS NOT NULL AND e.model != '<synthetic>' GROUP BY e.model, e.account_uuid, e.is_sidechain ORDER BY first`),
  };
  const row = store.prepare('SELECT rev, doc FROM outcomes WHERE id = ?');
  const put = store.prepare('INSERT OR REPLACE INTO outcomes VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM outcomes), ?, ?, ?)');
  let changed = 0;
  const save = (o, asked = o.askedAt) => {
    const doc = JSON.stringify(o), was = row.get(o.id);
    if (was?.doc === doc) return;
    put.run(o.id, Math.max((was?.rev ?? 0) + 1, now), asked, doc);
    changed++;
  };
  const m = input.machine;
  const count = { asks: 0, outcomes: 0, linked: 0, landed: 0, commits: 0 };
  store.exec('BEGIN');
  for (const a of store.prepare('SELECT * FROM asks WHERE at >= ? ORDER BY at').all(since)) {
    count.asks++;
    const mine = get.commits.all(a.id);
    if (!a.edited && !mine.length) continue;   // a question, or work the transcript does not show
    const to = get.next.get(a.session, a.at)?.at ?? Number.MAX_SAFE_INTEGER;
    const roles = get.roles.all(a.session, a.at, to).map((r) => {
      const e = get.effort.all(a.session, r.model, a.at, to);
      return { role: r.sub ? 'subagent' : 'lead', session: a.session, provider: 'claude-code', model: r.model, effort: e.length === 1 ? e[0].effort : null,
        account: r.email ?? r.acct ?? null, machine: m, startedAt: r.first, endedAt: r.last, cost: Math.round(r.cost * 1e4) / 1e4 };
    });
    const land = mine.map((c) => landed.get(c.sha) ?? bySame.get(`${c.repo}|${c.same}`) ?? byTime.get(timeKey(c.repo, c.same)) ?? firstPush(c));
    // Work in several repositories is named for the one it made most commits in, and landed when that did:
    // a repository beside another's commit would never be found live.
    const per = new Map();
    for (const c of mine) per.set(c.repo, (per.get(c.repo) ?? 0) + 1);
    const top = mine.length ? [...per].sort((x, y) => x[1] - y[1]).pop()[0] : gitTop(a.cwd);
    const last = land.filter((l, i) => l && mine[i].repo === top).sort((x, y) => x.at - y.at).pop() ?? null;   // of one push, the newest commit
    const seen = Math.max(a.at, ...roles.map((r) => r.endedAt));
    const open = to === Number.MAX_SAFE_INTEGER && now - seen < OPEN_MS;
    const fixes = [...new Set(mine.flatMap((c) => undoes.get(c.sha)).map(askOf).filter((x) => x && x !== a.id))];
    save({
      id: `${m}:${a.id}`, machine: m, title: a.title, repo: top ? remote(top) : null, project: top ? projectOf(top) : null, folder: top ? path.basename(top) : null,
      askedAt: a.at, askedBy: a.by, askRef: a.id, roles: roles.slice(-MOST.roles), commits: mine.slice(-MOST.commits).map((c) => ({ sha: c.sha, at: c.at, session: c.session })),
      tries: null, checks: get.checks.all(a.id).reverse().map((c) => ({ cmd: c.cmd, ok: c.ok === null ? null : !!c.ok, at: c.at })), review: null,
      landedAt: last?.at ?? null, landedSha: last?.sha ?? null, fixes: fixes.slice(-MOST.fixes).map((x) => `${m}:${x}`),
      state: land.some(Boolean) ? (land.every(Boolean) ? 'landed' : 'partly-landed') : mine.length ? 'committed' : open ? 'open' : 'ended',
    });
    count.outcomes++; count.commits += mine.length;
    if (mine.length) count.linked++;
    if (last) count.landed++;
  }

  // Other agents: their sessions, from the index. What was asked in them and what they committed is not read, so not said.
  const agentRoles = index.prepare(`SELECT c.model, MIN(c.ts) first, MAX(c.ts) last, SUM(c.cost_usd) cost, COALESCE(a.email, c.account) account
    FROM agent_calls c LEFT JOIN agent_accounts a ON a.account = c.account WHERE c.session_id = ? GROUP BY c.model, c.account ORDER BY first`);
  for (const s of index.prepare('SELECT * FROM agent_sessions WHERE last_ts >= ?').all(since)) {
    const top = gitTop(s.cwd);
    save({
      id: `${m}:${s.provider}:${s.session_id}`, machine: m, title: s.title ? titleOf(s.title) : null, repo: top ? remote(top) : null,
      project: top ? projectOf(top) : null, folder: top ? path.basename(top) : null, askedAt: null, askedBy: null, askRef: null,
      roles: agentRoles.all(s.session_id).slice(-MOST.roles).map((r) => ({ role: 'lead', session: s.session_id, provider: s.provider, model: r.model, effort: null,
        account: r.account ?? null, machine: m, startedAt: r.first, endedAt: r.last, cost: r.cost })),
      commits: null, tries: null, checks: null, review: null, landedAt: null, landedSha: null, fixes: null, state: now - s.last_ts < OPEN_MS ? 'open' : 'ended',
    }, s.last_ts);
    count.outcomes++;
  }
  store.exec('COMMIT');
  // What the window has left behind is not read again; an outcome keeps a while longer, for a reader that was away.
  store.prepare('DELETE FROM outcomes WHERE asked < ?').run(now - 60 * DAY);
  store.prepare('DELETE FROM calls WHERE end < ?').run(since);
  store.prepare('DELETE FROM efforts WHERE at < ?').run(since);
  store.close(); index.close();
  return { ...count, changed, read, behind, files: files.length, repos: tops.length, calls: calls.length };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { os.setPriority(10); } catch { /* as it is, then */ }
  const t = Date.now();
  const r = pass(JSON.parse(fs.readFileSync(0, 'utf8')));
  process.stdout.write(JSON.stringify({ ...r, ms: Date.now() - t }));
}
