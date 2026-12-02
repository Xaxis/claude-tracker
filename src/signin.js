import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { configFileOf } from './paths.js';

/** The platform whose store sign-ins are kept in: a test runs the Linux files on a Mac. */
const PLATFORM = () => process.env.CLAUDE_TRACKER_PLATFORM || process.platform;

/**
 * A profile's sign-in, read and written the way Claude Code itself does - so
 * moving one into a profile is what a /login there would have done, and every
 * session running in it carries on as that account.
 *
 * A sign-in has two halves. The tokens live in the profile's secure storage:
 * on macOS a Keychain item, elsewhere `<profile>/.credentials.json`. Only their
 * `claudeAiOauth` part is the account's; the rest of the store - an MCP server's
 * own tokens, say - belongs to the profile and stays put. The account's details
 * live in the profile's config file, as `oauthAccount`.
 *
 * Writes take the lock Claude Code takes for its own (a proper-lockfile at
 * `<profile>/.storage-write.lock`), so a switch never lands inside a refresh.
 */

const LOCK_STALE_MS = 15_000;
/** The longest command Claude Code sends through `security -i`; longer ones go as arguments. */
const SECURITY_LINE_MAX = 4032;

/** Run `fn` holding the profile's secure-storage write lock. */
export function withStorageLock(dir, fn) {
  const lock = path.join(dir, '.storage-write.lock');
  fs.mkdirSync(dir, { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try { fs.mkdirSync(lock); break; } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // A holder refreshes the lock's time while it lives; an old one was abandoned.
      try { if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.rmdirSync(lock); continue; } } catch { continue; }
      if (attempt >= 40) throw new Error(`${dir} is busy writing its sign-in; try again shortly`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
  try { return fn(); } finally { try { fs.rmdirSync(lock); } catch { /* already gone */ } }
}

/** The Keychain account Claude Code files its items under. */
function keychainAccount() {
  let user;
  try { user = process.env.USER || os.userInfo().username; } catch { user = null; }
  return user && /^[a-zA-Z0-9._-]+$/.test(user) ? user : 'claude-code-user';
}

/** The Keychain item a profile's tokens are in: suffixed with a hash of its folder, unless it is ~/.claude. */
export function keychainService(dir, isDefault) {
  const suffix = isDefault ? '' : `-${crypto.createHash('sha256').update(dir.normalize('NFC')).digest('hex').slice(0, 8)}`;
  return `Claude Code-credentials${suffix}`;
}

/** A store holding something that is not a sign-in: one cut short, say. What it held is gone. */
class Unreadable extends Error {}

function parseStore(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch { /* maybe hex */ }
  if (/^[0-9a-f]+$/i.test(t)) { try { return JSON.parse(Buffer.from(t, 'hex').toString('utf8')); } catch { /* not that either */ } }
  throw new Unreadable('its sign-in could not be read');
}

/** Where a profile keeps its tokens, and how to read and write them. */
export function storeOf(profile, platform = PLATFORM()) {
  const file = path.join(profile.dir, '.credentials.json');
  if (platform !== 'darwin') {
    return {
      read() { try { return parseStore(fs.readFileSync(file, 'utf8')); } catch (err) { if (err.code === 'ENOENT') return null; throw err; } },
      write(data) {
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
        fs.renameSync(tmp, file);
      },
    };
  }
  const service = keychainService(profile.dir, profile.isDefault);
  const account = keychainAccount();
  const security = process.env.CLAUDE_TRACKER_SECURITY || 'security';
  return {
    read() {
      try {
        return parseStore(execFileSync(security, ['find-generic-password', '-a', account, '-w', '-s', service], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 }));
      } catch (err) {
        if (err.status === 44) return null;   // no such item
        if (err.status == null) throw err;
        throw new Error(`the Keychain would not give up ${service} (security exited ${err.status})`);
      }
    },
    write(data) {
      // As Claude Code does: through stdin, so the secret is never on a command line -
      // unless it is too long for the 4 KB line `security -i` reads, which would drop it.
      const hex = Buffer.from(JSON.stringify(data), 'utf8').toString('hex');
      const line = `add-generic-password -U -a "${account}" -s "${service}" -X "${hex}"\n`;
      if (line.length <= SECURITY_LINE_MAX) execFileSync(security, ['-i'], { input: line, stdio: ['pipe', 'ignore', 'pipe'], timeout: 10_000 });
      else execFileSync(security, ['add-generic-password', '-U', '-a', account, '-s', service, '-X', hex], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 10_000 });
    },
  };
}

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

function writeJson(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** The config file a profile's account details are in - made if it has none yet. */
function configOf(profile) {
  return configFileOf(profile.dir) ?? (profile.isDefault
    ? path.join(path.dirname(profile.dir), `${path.basename(profile.dir)}.json`)
    : path.join(profile.dir, '.claude.json'));
}

/**
 * An access token, and a refresh token unless it is long-lived (`claude setup-token`:
 * a year, never refreshed). Claude Code empties both when a refresh is refused, and the
 * profile is logged out.
 */
const usable = (o) => typeof o?.accessToken === 'string' && o.accessToken !== ''
  && (o.refreshToken == null || (typeof o.refreshToken === 'string' && o.refreshToken !== ''));

/** What tells one sign-in from another: its refresh token, or a long-lived one's only token. */
const tokenOf = (signin) => signin?.oauth.refreshToken ?? signin?.oauth.accessToken;

/**
 * How long a profile's sign-in will go on working, from its tokens alone: null when it
 * holds none; `out` when Claude Code has logged it out (or it was cut short); and
 * `runsOutAt`, when its refresh token expires. That is fixed at the browser login and no
 * refresh moves it, so every sign-in lapses some weeks on, however much it is used.
 */
export function signinHealth(profile, platform = PLATFORM()) {
  let store;
  try { store = storeOf(profile, platform).read(); } catch (err) {
    if (err instanceof Unreadable) return { out: true, runsOutAt: null };
    throw err;
  }
  const o = store?.claudeAiOauth;
  if (!o) return null;
  const t = Number(o.refreshTokenExpiresAt);
  return { out: !usable(o), runsOutAt: t > 0 ? t : null, longLived: o.refreshToken == null };
}

/** A profile's sign-in: its tokens and its account, or null if it holds none. */
export function readSignin(profile, platform = PLATFORM()) {
  let store;
  try { store = storeOf(profile, platform).read(); } catch (err) {
    throw err instanceof Unreadable ? new Unreadable(`${profile.shown ?? profile.dir}'s sign-in could not be read`) : err;
  }
  const oauth = store?.claudeAiOauth;
  const account = readJson(configOf(profile))?.oauthAccount ?? null;
  return usable(oauth) && account?.accountUuid ? { oauth, account } : null;
}

/** Put a sign-in into a profile - or, with null, take the one it holds out. */
export function writeSignin(profile, signin, platform = PLATFORM()) {
  const store = storeOf(profile, platform);
  let data;
  try { data = store.read() ?? {}; } catch (err) { if (!(err instanceof Unreadable)) throw err; data = {}; }
  if (signin) data.claudeAiOauth = signin.oauth; else delete data.claudeAiOauth;
  store.write(data);
  const file = configOf(profile);
  const cfg = readJson(file) ?? {};
  if (signin) cfg.oauthAccount = signin.account; else delete cfg.oauthAccount;
  writeJson(file, cfg);
}

/**
 * Switch `profile` to the account held in `spare`, as a /login would. The
 * account it is on goes into `outgoing` - its own spare - so no sign-in is ever
 * lost, and none is ever left in two places to go stale.
 *
 * In this order, so stopping part-way leaves at worst a second copy, never a
 * missing one: the outgoing sign-in is saved first, then the profile takes the
 * incoming one, and only then is the spare emptied.
 */
export function switchSignin(profile, spare, outgoing, platform = PLATFORM()) {
  return withStorageLock(profile.dir, () => withStorageLock(spare.dir, () => {
    // A profile whose sign-in can no longer be read has nothing to keep: no session there can use it either.
    let current;
    try { current = readSignin(profile, platform); } catch (err) { if (!(err instanceof Unreadable)) throw err; current = null; }
    const incoming = readSignin(spare, platform);
    if (!incoming) throw new Error(`${spare.shown ?? spare.dir} holds no sign-in`);
    if (current && !outgoing) throw new Error(`nowhere to keep ${current.account.emailAddress}'s sign-in, so nothing was switched`);
    if (current) {
      withStorageLock(outgoing.dir, () => writeSignin(outgoing, current, platform));
      const saved = readSignin(outgoing, platform);
      if (tokenOf(saved) !== tokenOf(current)) throw new Error(`could not save ${current.account.emailAddress}'s sign-in, so nothing was switched`);
    }
    writeSignin(profile, incoming, platform);
    // The tokens, not only the account details beside them: a write the store dropped leaves the old ones.
    let taken = null;
    try { taken = readSignin(profile, platform); } catch { /* unreadable: not taken */ }
    if (tokenOf(taken) !== tokenOf(incoming) || taken.account.accountUuid !== incoming.account.accountUuid) {
      if (current) { try { writeSignin(profile, current, platform); } catch { /* its own copy is saved in outgoing */ } }
      throw new Error(`${profile.shown ?? profile.dir} did not take ${incoming.account.emailAddress}'s sign-in${current ? `, so it stays on ${current.account.emailAddress}` : ''}`);
    }
    writeSignin(spare, null, platform);
    return { from: current?.account ?? null, to: incoming.account };
  }));
}
