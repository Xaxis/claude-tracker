import { git, goBack, note, outcome } from './update.js';
import { serviceStatus } from './service.js';

/**
 * One update of the tracker, run by the version being replaced: all of its code
 * is loaded before the checkout moves, so a new version that cannot even start
 * is still gone back from. It moves the checkout and stops the service, which
 * launchd or systemd starts again, then watches the new one answer.
 */

const { dir, port, pid, from, to, release } = JSON.parse(process.argv[2]);
const PROOF = Number(process.env.CLAUDE_TRACKER_UPDATE_PROOF) || 20;    // seconds the same process has to keep answering
const TRIES = Number(process.env.CLAUDE_TRACKER_UPDATE_TRIES) || 300;   // counted, not timed: a laptop asleep has not failed
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (m) => console.error(`update: ${m}`);

const stop = (p) => { try { process.kill(p, 'SIGTERM'); } catch { /* gone */ } };
const get = async (p, ms) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { signal: AbortSignal.timeout(ms) }); if (!r.ok) throw new Error(`${p}: ${r.status}`); return r.json(); };

/** Resolves true once a service other than `old` answers, and goes on answering. */
async function answers(old) {
  let since = 0, who = null;
  for (let i = 0; i < TRIES; i++, await wait(1000)) {
    try {
      const h = await get('/api/health', 2000);
      // The service's own process, not a dashboard in a terminal that took the port meanwhile.
      if (h.pid === old || h.pid !== serviceStatus().pid) { who = null; continue; }
      if (h.pid !== who) { await get('/api/overview', 20_000); who = h.pid; since = i; }
      if (i - since >= PROOF) return true;
    } catch { who = null; }
  }
  return false;
}

const moved = await git(dir, 'merge', '-q', '--ff-only', to);
if (!moved.ok) note('tracker', { proving: null, why: `git would not move it: ${moved.said.split('\n')[0]}`, stuck: true });
else {
  say(`${from.slice(0, 7)} to ${to.slice(0, 7)}`);
  stop(pid);
  if (await answers(pid)) { outcome.worked('tracker', from, to, release); say(`${to.slice(0, 7)} works`); }
  else {
    const back = await goBack(dir, from, to);
    outcome.failed('tracker', from, to, back ? 'the tracker did not answer after it' : 'the tracker did not answer after it, and the checkout had changed since, so it was left');
    const p = serviceStatus().pid;
    if (p) stop(p);
    say(`${to.slice(0, 7)} did not answer; ${back ? `back at ${from.slice(0, 7)}: ${await answers(p) ? 'it answers' : 'it does not answer either'}` : 'the checkout changed meanwhile, so it was left'}`);
  }
  note('tracker', { proving: null });
}
