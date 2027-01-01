import crypto from 'node:crypto';

/**
 * What a browser signs for this machine, and whether it may have it done
 * (link.js). Nothing here trusts Overlook: a command counts by its signature, by
 * a key on this machine's own list, and by nothing else. Overlook's
 * docs/machines.md says the same of its side, and both are held to
 * test/fixtures/machine-api.json.
 */

const COMMAND_MS = 120_000, SKEW_MS = 60_000;
const SIGNED_MAX = 120_000;
export const MAY = ['answer', 'run', 'settings', 'approve'];
export const KEY_ID = /^[A-Za-z0-9_-]{43}$/;
export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const PUBLIC_KEY = /^B[A-Za-z0-9_-]{86}$/;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/;
const NONCE = /^[A-Za-z0-9_-]{22}$/;
/** A text of that form: a list of one such text would pass the test itself. */
const is = (form, v) => typeof v === 'string' && form.test(v);

/** What may be asked: which permission it takes, whether it is of one session, and its arguments (`?` may be left out). */
const ACTIONS = {
  ping: [null, false, {}],
  type: ['answer', true, { text: 'string' }],
  keys: ['answer', true, { keys: 'list' }],
  choice: ['answer', true, { choice: 'number' }],
  command: ['answer', true, { name: 'string', 'arg?': 'string' }],
  input: ['answer', true, { seq: 'list' }],
  stop: ['run', true, {}],
  start: ['run', false, { cwd: 'string', 'prompt?': 'string', 'model?': 'string', 'name?': 'string', 'skipPermissions?': 'boolean' }],
  // Only a start on this machine: another's pane is named with that machine.
  answer_start: ['run', false, { pane: /^%\d{1,6}$/, choice: 'number' }],
  board: ['settings', false, { project: 'string', on: 'boolean', 'mayMessage?': 'list' }],
  fallback: ['settings', false, { 'project?': 'string', mode: 'mode', 'provider?': 'string', 'model?': 'string', 'effort?': 'string', 'waitMin?': 'number' }],
  fallback_move: ['settings', false, { id: /^[0-9a-f]{6,40}$/, move: 'boolean' }],
  'key.approve': ['approve', false, { key: KEY_ID, publicKey: PUBLIC_KEY, label: /^.{1,60}$/u, person: /^.{3,254}$/u, may: 'list' }],
};

/** RFC 8785: JSON written the one way a signature can cover. Throws on what JSON can't hold. */
export function canonical(v) {
  if (typeof v === 'string' && /\p{Surrogate}/u.test(v)) throw new Error('half a character');
  if (v === null || typeof v !== 'object') {
    const s = typeof v === 'number' && !Number.isFinite(v) ? undefined : JSON.stringify(v);
    if (s === undefined) throw new Error('not JSON');
    return s;
  }
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${canonical(k)}:${canonical(v[k])}`).join(',')}}`;
}

/** What a signed text says; null unless it is an object written just so. */
function read(text) {
  if (typeof text !== 'string' || text.length > SIGNED_MAX) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) && canonical(v) === text ? v : null;
  } catch { return null; }
}

/** A key's id, from the key itself; null when it isn't one. */
export const keyIdOf = (publicKey) => (is(PUBLIC_KEY, publicKey) ? crypto.createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('base64url') : null);

/** An id's twelve letters, for a person to compare on two screens: its first 60 bits. */
export function letters(id) {
  const bits = Buffer.from(id, 'base64url').readBigUInt64BE() >> 4n;
  return Array.from({ length: 12 }, (_, i) => '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[Number((bits >> BigInt(55 - i * 5)) & 31n)]).join('').replace(/(.{4})(?=.)/g, '$1-');
}

export function signedBy(publicKey, text, signature) {
  if (!is(PUBLIC_KEY, publicKey) || !is(SIGNATURE, signature)) return false;
  const point = Buffer.from(publicKey, 'base64url');
  try {
    const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: point.toString('base64url', 1, 33), y: point.toString('base64url', 33) } });
    return crypto.verify('sha256', Buffer.from(text), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
  } catch { return false; }   // not a point on the curve
}

/**
 * Whether what came with the token is what the browser named in the line signed:
 * its own key, by its id, over just what this machine asked with.
 */
export function checkLink({ key, signed, signature, workspace }, { machine, line, code, claim, machineKey }) {
  return keyIdOf(key?.publicKey) === line
    && signed === canonical({ type: 'overlook.link', v: 1, machine, workspace: workspace?.id ?? null, key: line, code, claim, machineKey })
    && signedBy(key.publicKey, signed, signature);
}

function fits(v, want) {
  if (want instanceof RegExp) return is(want, v);
  if (want === 'mode') return v === null || ['off', 'ask', 'auto'].includes(v);
  return want === 'list' ? Array.isArray(v) : typeof v === want;
}
function argsFit(args, want) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  const names = new Set();
  for (const [k, kind] of Object.entries(want)) {
    const name = k.replace('?', '');
    names.add(name);
    if (Object.hasOwn(args, name) ? !fits(args[name], kind) : name === k) return false;
  }
  return Object.keys(args).every((k) => names.has(k));
}

/**
 * Whether to do what was handed over as `item` ({ id, signed, signature }):
 * { command, key } or { no }, the reason, by the contract's order. `m` is this
 * machine: { id, workspace, key(id), used(nonce), sessions }, `key` giving
 * { publicKey, may } from its own list, or nothing.
 */
export function judge(m, item, now = Date.now()) {
  const c = read(item.signed);
  if (!c || Object.keys(c).sort().join() !== 'action,args,expiresAt,id,key,machine,nonce,session,type,v,workspace') return { no: 'malformed' };
  if (c.type !== 'overlook.command' || c.v !== 1 || c.id !== item.id || !Number.isSafeInteger(c.expiresAt)
    || !is(NONCE, c.nonce) || (c.session !== null && typeof c.session !== 'string')) return { no: 'malformed' };
  if (c.machine !== m.id) return { no: 'wrong_machine' };
  if (c.workspace !== m.workspace) return { no: 'wrong_workspace' };
  const key = typeof c.key === 'string' && m.key(c.key);
  if (!key) return { no: 'unknown_key' };
  if (!signedBy(key.publicKey, item.signed, item.signature)) return { no: 'bad_signature' };
  if (now >= c.expiresAt + SKEW_MS) return { no: 'expired', key };
  if (c.expiresAt > now + COMMAND_MS + SKEW_MS) return { no: 'too_far_ahead', key };
  if (m.used(c.nonce)) return { no: 'replayed', key };
  const [needs, onSession, args] = Object.hasOwn(ACTIONS, c.action) ? ACTIONS[c.action] : ['none'];
  if (needs && !key.may.includes(needs)) return { no: 'not_allowed', key };
  if (onSession !== (c.session !== null)) return { no: 'malformed', key };
  if (c.session !== null && !m.sessions.has(c.session)) return { no: 'unknown_session', key };
  if (!argsFit(c.args, args)) return { no: 'malformed', key };
  if (c.action === 'key.approve') {
    const { may } = c.args;
    if (keyIdOf(c.args.publicKey) !== c.args.key || new Set(may).size !== may.length || may.some((x) => !MAY.includes(x))) return { no: 'malformed', key };
    // No one hands on more than they have.
    if (may.some((x) => !key.may.includes(x))) return { no: 'not_allowed', key };
  }
  return { command: c, key };
}
