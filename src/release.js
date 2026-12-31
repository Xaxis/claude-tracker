import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Signed releases. A tag `release/<n>` on a commit carries the owner's ed25519
 * signature over its number and that commit, so whoever can push to the origin
 * still cannot have a machine run what the owner did not sign. The keys taken,
 * two at most so one can follow the other, are in release-keys.json: in the
 * version running, never the one being fetched. While it has none, an update is
 * whatever is on main, as before.
 */
export const KEYS_FILE = 'release-keys.json';
const MOST_KEYS = 2;

/** What a version takes: { origins, keys }. One whose file cannot be read takes nothing: it is never taken for one without keys. */
export function accepted(text) {
  const { origins, keys } = JSON.parse(text);
  if (!Array.isArray(keys) || !Array.isArray(origins) || keys.length > MOST_KEYS) throw new Error(`${KEYS_FILE}: a list of origins, and of at most ${MOST_KEYS} keys`);
  return { origins, keys: keys.map((k) => publicKey(k)) };
}
export function acceptedIn(dir) {
  let text;
  try { text = fs.readFileSync(path.join(dir, KEYS_FILE), 'utf8'); } catch { return { broken: true, keys: [] }; }
  try { return accepted(text); } catch { return { broken: true, keys: [] }; }
}

function publicKey(base64) {
  const k = crypto.createPublicKey({ key: Buffer.from(String(base64), 'base64'), format: 'der', type: 'spki' });
  if (k.asymmetricKeyType !== 'ed25519') throw new Error(`${KEYS_FILE}: not an ed25519 key`);
  return k;
}
export const publicHalf = (key) => (key.type === 'public' ? key : crypto.createPublicKey(key)).export({ format: 'der', type: 'spki' }).toString('base64');

const said = (n, commit) => `claude-tracker release ${n}\ncommit ${commit}\n`;
/** What a release's tag says. */
export const sign = (n, commit, key) => `${said(n, commit)}signature ${crypto.sign(null, Buffer.from(said(n, commit)), key).toString('base64')}\n`;

/** { n, commit, signed } of what a tag says, or null where it is no release at all. */
export function readRelease(text, keys) {
  const m = /^claude-tracker release ([1-9]\d{0,8})\ncommit ([0-9a-f]{40}|[0-9a-f]{64})\nsignature ([A-Za-z0-9+/]{86}==)\s*$/.exec(text);
  if (!m) return null;
  const n = Number(m[1]), body = Buffer.from(said(n, m[2])), signature = Buffer.from(m[3], 'base64');
  return { n, commit: m[2], signed: keys.some((k) => crypto.verify(null, body, k, signature)) };
}

/** The whole of where a repository is, the same however it is reached: host and path, or a path on this machine. */
export function placeOf(url) {
  const u = String(url).trim().replace(/\/+$/, '').replace(/\.git$/, '');
  const m = /^(?:https|ssh):\/\/(?:[^@/]*@)?([^/:]+)(?::(?:22|443))?\/(.+)$/.exec(u) ?? /^(?:[^@/:]+@)?([^/:]+):(?!\/)(.+)$/.exec(u);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : /^[./]/.test(u) ? u : u.toLowerCase();
}
