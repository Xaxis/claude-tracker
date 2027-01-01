import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './paths.js';
import { isLoopback } from './hosts.js';
import { line } from './text.js';
import { KEY_ID, keyIdOf, letters } from './signed.js';

/**
 * What a machine linked to Overlook keeps, and how it calls. Everything is a file
 * of this user's alone in `link/`, one for each thing that changes by itself, as
 * the service (link.js) and the command (link-client.js) both write here:
 *
 *   machine.json   whose machine it is, its token and its own key. Written last,
 *                  so it is linked only once all the rest is there
 *   level.json     how much leaves it
 *   keys/<id>.json each browser it obeys, and what that one may ask for: nothing
 *                  counts as trusted but these
 *   used/<number>  each signed command's number used once, made before it is done
 *   ended.json     Overlook ended the token: nothing more is asked with it
 *   seen.json      how the last call went, for `link --status`
 *   asked.log      what was asked, by whom, and what became of it; never the words
 */
export const DIR = path.join(DATA_DIR, 'link');
const at = (...p) => path.join(DIR, ...p);
export const LEVELS = ['state', 'conversation', 'screen'];
export const OVERLOOK = 'https://overlook.technology';

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
function synced(f, flags, text = '') {
  const fd = fs.openSync(f, flags, 0o600);
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function syncDir(d) { const fd = fs.openSync(d, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
/** Written whole and on the disk before this returns. */
function put(f, v) {
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  const tmp = `${f}.${process.pid}.tmp`;
  synced(tmp, 'w', `${JSON.stringify(v, null, 2)}\n`);
  fs.renameSync(tmp, f);
  syncDir(path.dirname(f));
}

/* --- the link ---------------------------------------------------------------- */

/** { origin, machine, workspace, token, … }, with `ended` once Overlook ended it; null when not linked. */
export function linkOf() {
  const m = readJson(at('machine.json'));
  if (!m?.machine || !m.token) return null;
  const ended = readJson(at('ended.json'));
  return ended?.machine === m.machine ? { ...m, ended } : m;
}
export function saveLink(link, key, level) {
  forgetLink();
  setLevel(level);
  trust(key);
  put(at('machine.json'), link);
}
export const forgetLink = () => {
  // What makes it linked goes first.
  fs.rmSync(at('machine.json'), { force: true });
  fs.rmSync(DIR, { recursive: true, force: true, maxRetries: 5 });
};
export const endLink = (link, why) => put(at('ended.json'), { machine: link.machine, at: Date.now(), why });

/** What can't be read lets the least out. */
export const levelOf = () => { const l = readJson(at('level.json')); return LEVELS.includes(l) ? l : 'state'; };
export const setLevel = (level) => put(at('level.json'), level);
export const seen = () => readJson(at('seen.json'));
export const setSeen = (v) => put(at('seen.json'), v);

/* --- whom it obeys ------------------------------------------------------------- */

/** A browser on the list: { id, publicKey, label, person, may, how, at }; null for any other. */
export function keyOf(id) {
  const k = KEY_ID.test(id) ? readJson(at('keys', `${id}.json`)) : null;
  return k && k.id === id && keyIdOf(k.publicKey) === id && Array.isArray(k.may) ? k : null;
}
export function keys() {
  let names = [];
  try { names = fs.readdirSync(at('keys')); } catch { /* none */ }
  return names.filter((n) => n.endsWith('.json')).map((n) => keyOf(n.slice(0, -5))).filter(Boolean).sort((a, b) => a.at - b.at);
}
export function trust({ id, publicKey, label, person, may, how }) {
  if (keyIdOf(publicKey) !== id) throw new Error('that key does not have that id');
  put(at('keys', `${id}.json`), { id, publicKey, label: shown(label, 60), person: shown(person, 254), may, how, at: Date.now() });
}
/** Taking trust away is safe on anyone's word. True when it was there. */
export function distrust(id) {
  if (!keyOf(id)) return false;
  fs.rmSync(at('keys', `${id}.json`), { force: true });
  return true;
}

/* --- numbers used once ------------------------------------------------------------ */

const KEPT_MS = 24 * 3600e3;   // the contract asks ten minutes: a clock set back an hour finds them still
export const isUsed = (nonce) => fs.existsSync(at('used', nonce));
/** Keep one, on the disk; false when it was there, whichever process put it. Throws when it can't be kept. */
export function use(nonce) {
  fs.mkdirSync(at('used'), { recursive: true, mode: 0o700 });
  try { synced(at('used', nonce), 'wx'); } catch (err) { if (err.code === 'EEXIST') return false; throw err; }
  syncDir(at('used'));
  return true;
}
export function pruneUsed(now = Date.now()) {
  let names = [];
  try { names = fs.readdirSync(at('used')); } catch { /* none */ }
  for (const n of names) try { if (now - fs.statSync(at('used', n)).mtimeMs > KEPT_MS) fs.unlinkSync(at('used', n)); } catch { /* gone */ }
}

/* --- what was asked ------------------------------------------------------------------ */

const LOG_MAX = 256 * 1024;
/** `key`: the browser's, when its signature was good; else no one is named. */
export function noteAsked(key, e) {
  const f = at('asked.log');
  try {
    if (fs.existsSync(f) && fs.statSync(f).size > LOG_MAX) fs.writeFileSync(f, fs.readFileSync(f, 'utf8').split('\n').slice(-500).join('\n'));
    fs.appendFileSync(f, `${JSON.stringify({ at: Date.now(), person: key?.person ?? null, letters: key ? letters(key.id) : null, ...e })}\n`, { mode: 0o600 });
  } catch { /* unlinked meanwhile, or no room: it stands in the service's own log too */ }
}
export function lastAsked(n = 5) {
  try { return fs.readFileSync(at('asked.log'), 'utf8').trim().split('\n').slice(-n).map((l) => JSON.parse(l)); } catch { return []; }
}

/* --- calling Overlook ------------------------------------------------------------------ */

/** Text from Overlook, to print: one line, no terminal codes. */
export const shown = (s, max = 200) => line(String(s ?? '')).trim().slice(0, max);

/** Where Overlook is: over HTTPS, or on this machine itself, for a test. */
export function originOf(text) {
  let u;
  try { u = new URL(text); } catch { throw new Error(`${text} is not an address`); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback(u.host))) throw new Error(`${text}: only an https:// address, as a token is sent to it`);
  if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) throw new Error(`${text}: only the address itself, such as ${OVERLOOK}`);
  return u.origin;
}

const ANSWER_MAX = 16 * 1024 * 1024;
const CALL_MS = Number(process.env.CLAUDE_TRACKER_LINK_CALL_MS) || 30_000;

/**
 * One call. Resolves with { status, body }; throws with `status`, `code` and
 * `retryAfter` (seconds) when Overlook refuses. It goes where it was sent and
 * nowhere else: an answer that points elsewhere is a failure.
 */
export async function call({ origin, token = null }, method, p, send) {
  const res = await fetch(`${origin}/api/machine/v1${p}`, {
    method, redirect: 'manual', signal: AbortSignal.timeout(CALL_MS),
    headers: { accept: 'application/json', ...(send === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(send === undefined ? {} : { body: JSON.stringify(send) }),
  });
  const parts = [];
  let size = 0;
  for await (const b of res.body ?? []) {
    size += b.length;
    if (size > ANSWER_MAX) throw new Error('Overlook\'s answer is too large');
    parts.push(b);
  }
  let body = null;
  try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* said below */ }
  if (res.ok && body && typeof body === 'object') return { status: res.status, body };
  if (res.status >= 300 && res.status < 400) throw new Error('Overlook\'s address answers from somewhere else, so nothing was sent there');
  throw Object.assign(new Error(shown(body?.message, 300) || `Overlook answered ${res.status}`), {
    status: res.ok ? 502 : res.status, code: shown(body?.error, 40), retryAfter: Number(body?.retryAfter) || null,
  });
}
/** Why a call came to nothing, in words. */
export const whyNot = (err) => (err.name === 'TimeoutError' ? 'Overlook did not answer in time' : err.cause ? `Overlook can't be reached (${err.cause.code ?? err.cause.message})` : err.message);

/** A P-256 key of this machine's own: { publicKey, privateKey (JWK) }. */
export function newKey() {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  return { privateKey: jwk, publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url') };
}
