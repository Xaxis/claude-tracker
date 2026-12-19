// How long the tracker's event loop is held up, on this machine's real sessions:
// what Overlook's relay asks of it, replayed against one checkout's src/.
//
//   node bench/stall.mjs [--src DIR] [--rss MB] [--only turns|screens] [--transcript FILE ...]
//
// Read-only on everything real: the director and the panes run with a scratch
// data folder, read the real profiles' registries and transcripts, and only
// ever capture screens - nothing is typed or pressed. --rss grows this process
// first, as the service is grown, since starting tmux or ps costs more the
// bigger the process is. Spawns are counted by stand-ins for tmux and ps on PATH.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const SRC = path.resolve(opt('--src', path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'src')));
const only = opt('--only', null);
const files = args.flatMap((a, i) => (args[i - 1] === '--transcript' ? [path.resolve(a)] : []));

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-stall-'));
process.env.CLAUDE_TRACKER_DIR = path.join(scratch, 'data');
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
const shims = path.join(scratch, 'bin'), spawns = path.join(scratch, 'spawns.log');
fs.mkdirSync(shims);
for (const cmd of ['tmux', 'ps']) {
  const real = execFileSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(shims, cmd), `#!/bin/sh\necho "${cmd} $3" >> '${spawns}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
}
process.env.PATH = `${shims}:${process.env.PATH}`;
const counted = () => { try { return fs.readFileSync(spawns, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } };

const keep = [];
for (let i = 0; i < Number(opt('--rss', 0)); i++) keep.push(Buffer.alloc(1 << 20, 1));

/** The longest the loop was held while `fn` ran, and how long it took. */
async function held(what, fn) {
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  const before = counted().length;
  const t0 = performance.now();
  const r = await fn();
  const ms = performance.now() - t0;
  // A block that lasted to the end is seen only by the next timer.
  await new Promise((res) => setTimeout(res, 30));
  h.disable();
  const n = counted().length - before;
  console.log(`${what.padEnd(48)} ${String(Math.round(ms)).padStart(7)} ms   loop held at most ${String(Math.round(h.max / 1e6)).padStart(6)} ms (p99 ${Math.round(h.percentile(99) / 1e6)})   spawns ${n}`);
  return r;
}

const { discoverProfiles } = await import(`${SRC}/paths.js`);
const { startDirector } = await import(`${SRC}/director.js`);
const { startPanes } = await import(`${SRC}/panes.js`);

// Sessions running here, with their transcripts.
function liveTranscripts() {
  const out = [];
  for (const p of discoverProfiles()) {
    let names = [];
    try { names = fs.readdirSync(p.sessionsDir); } catch { continue; }
    for (const n of names) {
      let s; try { s = JSON.parse(fs.readFileSync(path.join(p.sessionsDir, n), 'utf8')); } catch { continue; }
      try { process.kill(s.pid, 0); } catch { continue; }
      for (const slug of fs.readdirSync(p.projectsDir)) {
        const f = path.join(p.projectsDir, slug, `${s.sessionId}.jsonl`);
        if (fs.existsSync(f)) { out.push(f); break; }
      }
    }
  }
  return [...new Set(out)];
}

if (only !== 'screens') {
  // The director, given each transcript as a session's that has just finished a turn.
  const list = (files.length ? files : liveTranscripts()).map((f, i) => ({ f, id: `bench-${i}`, mb: fs.statSync(f).size / 1048576 }));
  console.log(`turns: ${list.length} transcripts, ${Math.round(list.reduce((a, x) => a + x.mb, 0))} MB, the largest ${Math.round(Math.max(...list.map((x) => x.mb)))} MB`);
  const sessions = (status) => list.map((x) => ({ sessionId: x.id, pid: 1, status, statusAt: Date.now(), pane: null, cwd: '/' }));
  const hands = {
    sessions: () => sessions('idle'), transcript: (id) => list.find((x) => x.id === id)?.f ?? null, info: () => null, wake() {},
    here: () => ({ id: 'bench', name: 'bench' }), peers: () => [], act: async () => { throw new Error('read-only'); },
  };
  const dir = startDirector({ hands, log: (m) => console.error(m) });
  const { db } = await import(`${SRC}/db.js`);
  const done = () => db().prepare("SELECT COUNT(*) n FROM director_events WHERE kind = 'turn_done'").get().n;
  dir.sessions(sessions('busy'));
  await held('every session ends a turn (turn_done for each)', async () => {
    dir.sessions(sessions('idle'));
    while (done() < list.length) await new Promise((r) => setTimeout(r, 50));
  });
  const key = (await import(`${SRC}/director.js`)).ownerKey();
  const get = (p) => new Promise((resolve) => {
    const req = { method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: { authorization: `Bearer ${key}` } };
    const res = { headersSent: false, on() {}, off() {} };
    dir.handle(req, res, new URL(`http://127.0.0.1/api/director${p}`), (_res, body, status = 200) => resolve({ status, body }));
  });
  const last = await get(`/sessions/${list[0].id}`);
  if (last.status !== 200) throw new Error(JSON.stringify(last.body));
  const turnsOf = new Map(db().prepare("SELECT session, detail FROM director_events WHERE kind = 'turn_done'").all().map((r) => [r.session, JSON.parse(r.detail).n]));
  for (const round of ['first', 'again']) {
    // As Overlook's relay asks for a session's newest turns: from the one before the last it has.
    await held(`the relay: last turn of each, ${round}`, () => Promise.all(list.map((x) => get(`/sessions/${x.id}/turns?after=${turnsOf.get(x.id) - 1}`))));
    await held(`the relay: screen of each, from its turns, ${round}`, () => Promise.all(list.map((x) => get(`/sessions/${x.id}/screen`))));
  }
  dir.stop();
}

if (only !== 'turns') {
  const panes = startPanes();
  await held('the panes: first look at every session', async () => { while (!panes.sessions()) await new Promise((r) => setTimeout(r, 100)); });
  const inTmux = panes.sessions().filter((s) => s.controllable);
  console.log(`screens: ${inTmux.length} sessions in tmux`);
  for (const round of [1, 2]) {
    await held(`the relay: every screen at once, with colours (${round})`, () => Promise.allSettled(inTmux.map((s) => panes.act({ op: 'screen', sessionId: s.sessionId, ansi: true }))));
  }
  await held('the relay: one screen at a time, 10 times', async () => {
    for (let i = 0; i < 10; i++) await panes.act({ op: 'screen', sessionId: inTmux[i % inTmux.length].sessionId, ansi: true }).catch(() => {});
  });
  panes.stop();
}
console.log('spawns by command:', JSON.stringify(counted().reduce((m, l) => ({ ...m, [l]: (m[l] ?? 0) + 1 }), {})));
process.exit(0);
