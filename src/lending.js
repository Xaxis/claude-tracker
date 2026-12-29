import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { gitTop, heavyBin, projectOf } from './machine.js';

/**
 * What this machine lends the owner's others - the cores and memory their jobs
 * may use here when they are full - and what of its own is away. claude-core's
 * `spill`, beside heavy, keeps the settings, checks a change and does the
 * lending; this reads it every few seconds and passes the owner's changes on.
 */

const EVERY = 10e3;
const OPTED_EVERY = 5 * 60e3;
const FIELDS = { on: 'boolean', cores: 'number', memGb: 'number', powerOnly: 'boolean', sends: 'boolean' };

let last = null, timer = null, opted = [], optedAt = 0;

/** spill, where it is installed: BOX_SPILL_BIN, or beside heavy; null with a claude-core too old for it. */
function spillBin() {
  const heavy = heavyBin();
  const c = process.env.BOX_SPILL_BIN || (heavy && path.join(path.dirname(fs.realpathSync(heavy)), 'spill'));
  try { fs.accessSync(c, fs.constants.X_OK); return c; } catch { return null; }
}

const spill = (args, by = null) => new Promise((resolve, reject) => {
  const bin = spillBin();
  if (!bin) { reject(new Error('This machine\'s claude-core cannot lend yet: update it.')); return; }
  execFile(bin, args, { encoding: 'utf8', timeout: 15e3, env: by ? { ...process.env, BOX_PRIORITY_BY: by } : process.env },
    // Its last line is a sentence for the owner.
    (err, out, said) => (err ? reject(new Error(said.trim().split('\n').pop() || 'It did not answer.')) : resolve(out)));
});

/** Read it again: what `spill --json` says, and the projects here that let their jobs travel. */
export async function refreshLending(dirs = null) {
  try {
    const v = JSON.parse(await spill(['--json']));
    if (dirs && Date.now() - optedAt > OPTED_EVERY) {
      const tops = new Set(dirs().map(gitTop).filter(Boolean));
      opted = [...new Set([...tops].filter((t) => fs.existsSync(path.join(t, '.claude', 'spill.json'))).map(projectOf))].sort();
      optedAt = Date.now();
    }
    last = { ...v, optedIn: opted };
  } catch { last = null; }
  return last;
}

/** Keep it read, with the folders sessions ran in from `dirs()`. */
export function startLending(dirs) {
  if (timer) return;
  refreshLending(dirs);
  timer = setInterval(() => refreshLending(dirs), EVERY);
  timer.unref?.();
}

/** The last reading; null when this machine cannot lend. */
export const lendingView = () => last;

/** The fields of `b` that change something, checked against what the machine has; throws a sentence for the owner. */
export function checkLending(b, max = null) {
  const out = {};
  for (const [k, type] of Object.entries(FIELDS)) {
    if (b?.[k] === undefined) continue;
    if (typeof b[k] !== type) throw new Error(type === 'boolean' ? `The setting ${k} is true or false.` : `The setting ${k} is a whole number.`);
    const most = max?.[k];
    if (type === 'number' && (!Number.isInteger(b[k]) || b[k] < 1 || (most && b[k] > most))) {
      throw new Error(k === 'cores' ? `Cores go from 1 to ${most ?? 'what the machine has'}.` : `Memory goes from 1 to ${most ? `${most} GB` : 'what the machine has'}, in whole numbers.`);
    }
    out[k] = b[k];
  }
  if (!Object.keys(out).length) throw new Error('Nothing was given to set.');
  return out;
}

/** The owner's change, through spill, which records it as `by`'s; resolves once the view has it. */
export async function setLending(change, by = 'claude-tracker') {
  const c = checkLending(change);
  await spill(['set', ...Object.entries(c).map(([k, v]) => `${k}=${v === true ? 'yes' : v === false ? 'no' : v}`)], by);
  return refreshLending();
}

/** For tests. */
export function resetLending() { last = null; opted = []; optedAt = 0; clearInterval(timer); timer = null; }
