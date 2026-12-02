import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

/*
 * Switching a profile's sign-in, in a child process with a scratch home: its
 * own profiles, spares and running sessions, with made-up tokens. Nothing here
 * touches a real sign-in.
 */
const SRC = new URL('../src/', import.meta.url).href;
const CLI = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'cli.js');

// Sign-ins here are files, as on Linux, on every machine. On a Mac the real security(1) would be
// asked to store into a scratch home's keychain, which does not exist: a system dialog the user
// has to dismiss. The Keychain store's own tests pass 'darwin' and a stand-in security(1).
process.env.CLAUDE_TRACKER_PLATFORM = 'linux';

function scratch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-switch-'));
  test.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** Run `body` in a child with HOME at `root`; it prints JSON, which comes back parsed. */
function inChild(root, body, env = {}) {
  const script = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { spawn } from 'node:child_process';
    const HOME = process.env.HOME, MIN = 60_000, HOUR = 60 * MIN, now = Date.now();
    const { db } = await import('${SRC}db.js');
    const api = await import('${SRC}api.js');
    const F = await import('${SRC}failover.js');
    const S = await import('${SRC}signin.js');
    const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
    const account = (uuid, email) => ({ accountUuid: uuid, emailAddress: email, organizationUuid: 'org-' + uuid });
    const token = (who) => ({ accessToken: 'at-' + who, refreshToken: 'rt-' + who, expiresAt: now + HOUR, scopes: [] });
    const sleepers = [];
    const running = (dir, id) => {
      const p = spawn('sleep', ['60'], { stdio: 'ignore' }); sleepers.push(p);
      fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'sessions', p.pid + '.json'), JSON.stringify({ pid: p.pid, sessionId: id, status: 'busy', kind: 'interactive', cwd: HOME, updatedAt: now }));
    };
    const reading = (acct, type, pct, resetsAt) => db().prepare("INSERT INTO utilization (ts, session_id, account_uuid, limit_type, pct, resets_at) VALUES (?, 'r-' || ?, ?, ?, ?, ?)").run(now - MIN, acct + type, acct, type, pct, resetsAt);
    const out = await (async () => { ${body} })();
    for (const p of sleepers) p.kill();
    console.log(JSON.stringify(out));`;
  const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], {
    env: { ...process.env, HOME: root, CLAUDE_TRACKER_DIR: path.join(root, 'data'), CLAUDE_TRACKER_NOTIFY: '0',
      CLAUDE_CONFIG_DIR: '', CLAUDE_TRACKER_EXTRA_DIRS: '', ...env },
    encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

/** ~/.claude signed into A, with an MCP server's own token beside A's; spares for B and C. */
const SETUP = `
  const main = path.join(HOME, '.claude');
  fs.mkdirSync(path.join(main, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(main, 'settings.json'), '{}');
  fs.writeFileSync(path.join(main, '.credentials.json'), JSON.stringify({ claudeAiOauth: token('A'), mcpOAuth: { linear: { accessToken: 'mcp' } } }));
  fs.writeFileSync(path.join(HOME, '.claude.json'), JSON.stringify({ oauthAccount: account('A', 'a@x.com'), mcpServers: { linear: {} }, userID: 'me' }));
  db().prepare("INSERT INTO accounts (account_uuid, email, last_seen) VALUES ('A', 'a@x.com', ?), ('B', 'b@x.com', ?), ('C', 'c@x.com', ?)").run(now, now, now);
  for (const who of ['B', 'C']) {
    const s = F.makeSpare(who.toLowerCase() + '@x.com');
    S.writeSignin(s, { oauth: token(who), account: account(who, who.toLowerCase() + '@x.com') });
  }
  reading('B', 'five_hour', 10, now + 2 * HOUR); reading('B', 'seven_day', 20, now + 4 * 86400e3);
  reading('C', 'five_hour', 50, now + 2 * HOUR);
  running(main, 'sess-1'); running(main, 'sess-2');
`;

test('a profile running low switches to the spare with the most room, and every sign-in ends up in exactly one place', () => {
  const root = scratch();
  const out = inChild(root, `${SETUP}
    reading('A', 'five_hour', 95, now + 3 * HOUR);
    F.setFailover({ mode: 'auto', at: 90 });
    const ov = api.overview(), live = api.liveSessions();
    const p = F.plan(ov, live);
    const first = F.runFailover(ov, live);
    const again = F.runFailover(api.overview(), api.liveSessions());
    return {
      plan: p.entries.map((e) => [e.profile, e.label, e.due, e.target?.label, e.sessions]),
      first: first.map((m) => [m.status, m.from_account, m.to_account, m.error]), again: again.length,
      main: { store: read(path.join(main, '.credentials.json')), config: read(path.join(HOME, '.claude.json')) },
      spareB: { store: read(path.join(HOME, '.claude-pool-b', '.credentials.json')), config: read(path.join(HOME, '.claude-pool-b', '.claude.json')) },
      spareA: { store: read(path.join(HOME, '.claude-pool-a', '.credentials.json')), config: read(path.join(HOME, '.claude-pool-a', '.claude.json')), mark: read(path.join(HOME, '.claude-pool-a', '.claude-tracker-spare')) },
      lockGone: !fs.existsSync(path.join(main, '.storage-write.lock')),
    };
  `);
  assert.deepEqual(out.plan, [['~/.claude', 'a@x.com', true, 'b@x.com', 2]]);
  assert.deepEqual(out.first, [['switched', 'A', 'B', null]]);
  assert.equal(out.again, 0, 'a switched profile is left to settle');
  // ~/.claude holds B now - and kept everything that is not the account's.
  assert.equal(out.main.store.claudeAiOauth.refreshToken, 'rt-B');
  assert.deepEqual(out.main.store.mcpOAuth, { linear: { accessToken: 'mcp' } });
  assert.equal(out.main.config.oauthAccount.accountUuid, 'B');
  assert.deepEqual([out.main.config.mcpServers, out.main.config.userID], [{ linear: {} }, 'me']);
  // B's spare gave its sign-in up; A's went into a spare of its own.
  assert.equal(out.spareB.store.claudeAiOauth, undefined);
  assert.equal(out.spareB.config.oauthAccount, undefined);
  assert.equal(out.spareA.store.claudeAiOauth.refreshToken, 'rt-A');
  assert.equal(out.spareA.config.oauthAccount.accountUuid, 'A');
  assert.deepEqual(out.spareA.mark, { email: 'a@x.com' });
  assert.equal(out.lockGone, true);
});

test('a director\'s profile, on a subscription of its own, is never failed over', () => {
  const root = scratch();
  const out = inChild(root, `${SETUP}
    // Signed into A as far as its config says - the worst case - and running low.
    const bot = path.join(HOME, '.claude-bot');
    fs.mkdirSync(path.join(bot, 'projects'), { recursive: true });
    fs.writeFileSync(path.join(bot, 'settings.json'), '{}');
    fs.writeFileSync(path.join(bot, '.claude.json'), JSON.stringify({ oauthAccount: account('A', 'a@x.com') }));
    running(bot, 'bot-1');
    reading('A', 'five_hour', 95, now + 3 * HOUR);
    F.setFailover({ mode: 'auto', at: 90 });
    const before = F.plan(api.overview(), api.liveSessions()).entries.map((e) => e.profile);
    fs.writeFileSync(path.join(process.env.CLAUDE_TRACKER_DIR, 'director.json'), JSON.stringify({ accounts: { bot: { env: path.join(HOME, 'bot.env'), profile: '~/.claude-bot' } } }));
    const after = F.plan(api.overview(), api.liveSessions()).entries.map((e) => e.profile);
    return { before, after };
  `);
  assert.ok(out.before.includes('~/.claude-bot'), JSON.stringify(out.before));
  assert.deepEqual(out.after, ['~/.claude']);
});

test('nothing switches while failover is off, below the threshold, or when the account frees up within the wait', () => {
  const root = scratch();
  const out = inChild(root, `${SETUP}
    reading('A', 'five_hour', 95, now + 3 * HOUR);
    const off = F.runFailover(api.overview(), api.liveSessions()).length;
    F.setFailover({ mode: 'auto', at: 97 });
    const below = F.runFailover(api.overview(), api.liveSessions()).length;
    // Refused, but back in five minutes: not worth it.
    F.setFailover({ at: 90 });
    db().prepare("INSERT INTO limit_events (ts, session_id, account_uuid, limit_type, resets_at, status) VALUES (?, 'x', 'A', 'five_hour', ?, 'rejected')").run(now - MIN, Math.floor((now + 5 * MIN) / 1000));
    db().prepare("UPDATE utilization SET resets_at = ? WHERE account_uuid = 'A'").run(now + 5 * MIN);
    const soon = F.runFailover(api.overview(), api.liveSessions()).length;
    return { off, below, soon, still: read(path.join(HOME, '.claude.json')).oauthAccount.accountUuid };
  `);
  assert.deepEqual(out, { off: 0, below: 0, soon: 0, still: 'A' });
});

/**
 * A stand-in for security(1): items in a JSON file, keyed by service and account.
 * Like the real one, `security -i` reads each command into a 4 KB line, and one
 * longer than that is cut short.
 */
function fakeSecurity(root) {
  const items = path.join(root, 'keychain.json');
  const security = path.join(root, 'security');
  fs.writeFileSync(security, `#!${process.execPath}
const fs = require('fs'); const f = ${JSON.stringify(items)};
const db = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
const opt = (args, k) => args[args.indexOf(k) + 1];
let args = process.argv.slice(2);
if (args[0] !== 'find-generic-password') fs.appendFileSync(f + '.calls', (args[0] === '-i' ? 'stdin' : 'args') + '\\n');
if (args[0] === '-i') {
  const line = fs.readFileSync(0, 'utf8').split('\\n')[0];
  // A longer line is cut at the buffer: the item gets what of its value fit, and cannot be read back.
  args = line.slice(0, 4095).match(/"[^"]*"|\\S+/g).map((x) => x.replace(/^"|"$/g, ''));
}
const key = opt(args, '-s') + '|' + opt(args, '-a');
if (args[0] === 'find-generic-password') { if (!(key in db)) process.exit(44); process.stdout.write(db[key]); }
else if (args[0] === 'add-generic-password' && opt(args, '-s') === process.env.FAKE_SECURITY_DROP) process.exit(0);
else if (args[0] === 'add-generic-password' && opt(args, '-s') === process.env.FAKE_SECURITY_GARBLE && !fs.existsSync(f + '.garbled')) {
  fs.writeFileSync(f + '.garbled', ''); db[key] = '{"claudeAiOauth":{"acc'; fs.writeFileSync(f, JSON.stringify(db));
}
else if (args[0] === 'add-generic-password') { db[key] = Buffer.from(opt(args, '-X'), 'hex').toString('utf8'); fs.writeFileSync(f, JSON.stringify(db)); }
`, { mode: 0o755 });
  return { items, security };
}

test('on macOS the sign-in moves between Keychain items named as Claude Code names them', () => {
  const root = scratch();
  const { items, security } = fakeSecurity(root);
  const user = os.userInfo().username;
  const hash = (dir) => crypto.createHash('sha256').update(dir).digest('hex').slice(0, 8);
  const spareDir = path.join(root, '.claude-pool-b'), outDir = path.join(root, '.claude-pool-a');
  fs.writeFileSync(items, JSON.stringify({
    [`Claude Code-credentials|${user}`]: JSON.stringify({ claudeAiOauth: { accessToken: 'at-A', refreshToken: 'rt-A' }, mcpOAuth: { x: 1 } }),
    [`Claude Code-credentials-${hash(spareDir)}|${user}`]: JSON.stringify({ claudeAiOauth: { accessToken: 'at-B', refreshToken: 'rt-B' } }),
  }));
  const out = inChild(root, `
    const main = { dir: path.join(HOME, '.claude'), isDefault: true };
    fs.mkdirSync(main.dir, { recursive: true });
    fs.writeFileSync(path.join(HOME, '.claude.json'), JSON.stringify({ oauthAccount: account('A', 'a@x.com') }));
    const spare = { dir: path.join(HOME, '.claude-pool-b'), isDefault: false };
    fs.mkdirSync(spare.dir, { recursive: true });
    fs.writeFileSync(path.join(spare.dir, '.claude.json'), JSON.stringify({ oauthAccount: account('B', 'b@x.com') }));
    const outgoing = { dir: path.join(HOME, '.claude-pool-a'), isDefault: false };
    fs.mkdirSync(outgoing.dir, { recursive: true });
    const r = S.switchSignin(main, spare, outgoing, 'darwin');
    return { from: r.from.accountUuid, to: r.to.accountUuid, config: read(path.join(HOME, '.claude.json')).oauthAccount.accountUuid };
  `, { USER: user, CLAUDE_TRACKER_SECURITY: security });
  assert.deepEqual(out, { from: 'A', to: 'B', config: 'B' });
  const kc = JSON.parse(fs.readFileSync(items, 'utf8'));
  const item = (svc) => JSON.parse(kc[`${svc}|${user}`]);
  assert.equal(item('Claude Code-credentials').claudeAiOauth.refreshToken, 'rt-B');
  assert.deepEqual(item('Claude Code-credentials').mcpOAuth, { x: 1 }, "the profile's other tokens stay");
  assert.equal(item(`Claude Code-credentials-${hash(spareDir)}`).claudeAiOauth, undefined);
  assert.equal(item(`Claude Code-credentials-${hash(outDir)}`).claudeAiOauth.refreshToken, 'rt-A');
});

test('on macOS a sign-in too long for one security -i line still moves, as arguments', () => {
  const root = scratch();
  const { items, security } = fakeSecurity(root);
  const user = os.userInfo().username;
  const hash = (dir) => crypto.createHash('sha256').update(dir).digest('hex').slice(0, 8);
  const spareDir = path.join(root, '.claude-pool-b');
  // A profile several MCP servers have signed into: its Keychain item runs past 4 KB as hex.
  const mcpOAuth = Object.fromEntries(['linear', 'slack', 'github', 'notion', 'sentry', 'figma'].map((n) => [n,
    { serverName: n, serverUrl: `https://mcp.${n}.com/mcp`, accessToken: n.repeat(40).slice(0, 180), refreshToken: n.repeat(40).slice(0, 180), expiresAt: 1 }]));
  fs.writeFileSync(items, JSON.stringify({
    [`Claude Code-credentials|${user}`]: JSON.stringify({ claudeAiOauth: { accessToken: 'at-A', refreshToken: 'rt-A' }, mcpOAuth }),
    [`Claude Code-credentials-${hash(spareDir)}|${user}`]: JSON.stringify({ claudeAiOauth: { accessToken: 'at-B', refreshToken: 'rt-B' } }),
  }));
  const out = inChild(root, `
    const main = { dir: path.join(HOME, '.claude'), isDefault: true };
    fs.mkdirSync(main.dir, { recursive: true });
    fs.writeFileSync(path.join(HOME, '.claude.json'), JSON.stringify({ oauthAccount: account('A', 'a@x.com') }));
    const spare = { dir: path.join(HOME, '.claude-pool-b'), isDefault: false };
    fs.mkdirSync(spare.dir, { recursive: true });
    fs.writeFileSync(path.join(spare.dir, '.claude.json'), JSON.stringify({ oauthAccount: account('B', 'b@x.com') }));
    const outgoing = { dir: path.join(HOME, '.claude-pool-a'), isDefault: false };
    fs.mkdirSync(outgoing.dir, { recursive: true });
    const r = S.switchSignin(main, spare, outgoing, 'darwin');
    return { to: r.to.accountUuid };
  `, { USER: user, CLAUDE_TRACKER_SECURITY: security });
  assert.equal(out.to, 'B');
  const item = JSON.parse(JSON.parse(fs.readFileSync(items, 'utf8'))[`Claude Code-credentials|${user}`]);
  assert.equal(item.claudeAiOauth.refreshToken, 'rt-B');
  assert.deepEqual(item.mcpOAuth, mcpOAuth, "the MCP servers' tokens stay");
  // Short items still go through stdin, so their secret is never on a command line.
  assert.deepEqual(fs.readFileSync(`${items}.calls`, 'utf8').trim().split('\n'), ['stdin', 'args', 'stdin']);
});

test('on macOS a write the Keychain drops is caught: nothing switches and no sign-in is lost', () => {
  const root = scratch();
  const { items, security } = fakeSecurity(root);
  const user = os.userInfo().username;
  const hash = (dir) => crypto.createHash('sha256').update(dir).digest('hex').slice(0, 8);
  const spareDir = path.join(root, '.claude-pool-b');
  fs.writeFileSync(items, JSON.stringify({
    [`Claude Code-credentials|${user}`]: JSON.stringify({ claudeAiOauth: { accessToken: 'at-A', refreshToken: 'rt-A' } }),
    [`Claude Code-credentials-${hash(spareDir)}|${user}`]: JSON.stringify({ claudeAiOauth: { accessToken: 'at-B', refreshToken: 'rt-B' } }),
  }));
  const out = inChild(root, `
    const main = { dir: path.join(HOME, '.claude'), isDefault: true, shown: '~/.claude' };
    fs.mkdirSync(main.dir, { recursive: true });
    fs.writeFileSync(path.join(HOME, '.claude.json'), JSON.stringify({ oauthAccount: account('A', 'a@x.com') }));
    const spare = { dir: path.join(HOME, '.claude-pool-b'), isDefault: false };
    fs.mkdirSync(spare.dir, { recursive: true });
    fs.writeFileSync(path.join(spare.dir, '.claude.json'), JSON.stringify({ oauthAccount: account('B', 'b@x.com') }));
    const outgoing = { dir: path.join(HOME, '.claude-pool-a'), isDefault: false };
    fs.mkdirSync(outgoing.dir, { recursive: true });
    let error = null;
    try { S.switchSignin(main, spare, outgoing, 'darwin'); } catch (err) { error = err.message; }
    return { error, main: S.readSignin(main, 'darwin'), spare: S.readSignin(spare, 'darwin') };
  `, { USER: user, CLAUDE_TRACKER_SECURITY: security, FAKE_SECURITY_DROP: 'Claude Code-credentials' });
  assert.equal(out.error, "~/.claude did not take b@x.com's sign-in, so it stays on a@x.com");
  assert.equal(out.main.oauth.refreshToken, 'rt-A');
  assert.equal(out.main.account.accountUuid, 'A', 'its account details go back with its tokens');
  assert.equal(out.spare.oauth.refreshToken, 'rt-B', 'the spare keeps its sign-in');
});

/** ~/.claude signed into A and a spare holding B, in the fake Keychain; `main` set to `item`, as it reads. */
function keychainPair(root, items, main) {
  const user = os.userInfo().username;
  const hash = (dir) => crypto.createHash('sha256').update(dir).digest('hex').slice(0, 8);
  fs.writeFileSync(items, JSON.stringify({
    [`Claude Code-credentials|${user}`]: main,
    [`Claude Code-credentials-${hash(path.join(root, '.claude-pool-b'))}|${user}`]: JSON.stringify({ claudeAiOauth: { accessToken: 'at-B', refreshToken: 'rt-B' } }),
  }));
  return `
    const main = { dir: path.join(HOME, '.claude'), isDefault: true, shown: '~/.claude' };
    fs.mkdirSync(main.dir, { recursive: true });
    fs.writeFileSync(path.join(HOME, '.claude.json'), JSON.stringify({ oauthAccount: account('A', 'a@x.com') }));
    const spare = { dir: path.join(HOME, '.claude-pool-b'), isDefault: false };
    fs.mkdirSync(spare.dir, { recursive: true });
    fs.writeFileSync(path.join(spare.dir, '.claude.json'), JSON.stringify({ oauthAccount: account('B', 'b@x.com') }));
    const outgoing = { dir: path.join(HOME, '.claude-pool-a'), isDefault: false };
    fs.mkdirSync(outgoing.dir, { recursive: true });
    const safe = (fn) => { try { return fn(); } catch (err) { return { error: err.message }; } };
  `;
}

test('on macOS a profile whose sign-in was cut short is signed into the spare’s account, as a /login would', () => {
  const root = scratch();
  const { items, security } = fakeSecurity(root);
  const user = os.userInfo().username;
  const out = inChild(root, `${keychainPair(root, items, '7b22636c61756465416')}
    const r = S.switchSignin(main, spare, outgoing, 'darwin');
    return { from: r.from, to: r.to.accountUuid, main: S.readSignin(main, 'darwin'), spare: S.readSignin(spare, 'darwin') };
  `, { USER: user, CLAUDE_TRACKER_SECURITY: security });
  assert.equal(out.from, null, 'nothing readable to keep');
  assert.equal(out.to, 'B');
  assert.equal(out.main.oauth.refreshToken, 'rt-B', 'readable again, as B');
  assert.equal(out.spare, null, 'moved, not copied');
});

test('on macOS a write that leaves the profile unreadable puts its sign-in back, and the spare keeps its own', () => {
  const root = scratch();
  const { items, security } = fakeSecurity(root);
  const user = os.userInfo().username;
  const out = inChild(root, `${keychainPair(root, items, JSON.stringify({ claudeAiOauth: { accessToken: 'at-A', refreshToken: 'rt-A' } }))}
    const r = safe(() => S.switchSignin(main, spare, outgoing, 'darwin'));
    return { error: r.error, main: S.readSignin(main, 'darwin'), spare: S.readSignin(spare, 'darwin') };
  `, { USER: user, CLAUDE_TRACKER_SECURITY: security, FAKE_SECURITY_GARBLE: 'Claude Code-credentials' });
  assert.equal(out.error, "~/.claude did not take b@x.com's sign-in, so it stays on a@x.com");
  assert.equal(out.main.oauth.refreshToken, 'rt-A');
  assert.equal(out.spare.oauth.refreshToken, 'rt-B');
});

test('a sign-in that cannot be read is named by its profile', () => {
  const root = scratch();
  const out = inChild(root, `
    const p = { dir: path.join(HOME, 'p'), shown: '~/p' };
    fs.mkdirSync(p.dir, { recursive: true });
    fs.writeFileSync(path.join(p.dir, '.credentials.json'), '{"claudeAiOauth":{"acc');
    try { S.readSignin(p, 'linux'); return null; } catch (err) { return err.message; }
  `);
  assert.equal(out, "~/p's sign-in could not be read");
});

test('a lock Claude Code left behind is taken over once stale', () => {
  const root = scratch();
  const out = inChild(root, `
    const lock = path.join(HOME, 'p', '.storage-write.lock');
    fs.mkdirSync(lock, { recursive: true });
    const old = (Date.now() - 60_000) / 1000;
    fs.utimesSync(lock, old, old);
    return { ran: S.withStorageLock(path.join(HOME, 'p'), () => fs.existsSync(lock)), after: fs.existsSync(lock) };
  `);
  assert.deepEqual(out, { ran: true, after: false }, 'held while it ran, released after');
});

test('pool add signs an account into a spare, and undoes a login that came back as someone else', () => {
  const root = scratch();
  fs.mkdirSync(path.join(root, '.claude', 'projects'), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude', 'settings.json'), '{}');
  fs.writeFileSync(path.join(root, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'main', emailAddress: 'main@x.com' } }));
  const fake = path.join(root, 'claude');
  fs.writeFileSync(fake, `#!/bin/sh
case "$2" in
  login) printf '{"oauthAccount":{"accountUuid":"u-%s","emailAddress":"%s"}}' "$AS" "$AS" > "$CLAUDE_CONFIG_DIR/.claude.json"
         printf '{"claudeAiOauth":{"accessToken":"at","refreshToken":"rt-%s"}}' "$AS" > "$CLAUDE_CONFIG_DIR/.credentials.json" ;;
esac
`, { mode: 0o755 });
  const add = (as, ...args) => spawnSync(process.execPath, [CLI, 'pool', 'add', ...args], {
    env: { ...process.env, HOME: root, CLAUDE_TRACKER_DIR: path.join(root, 'data'), CLAUDE_TRACKER_CLAUDE: fake, AS: as, CLAUDE_CONFIG_DIR: '', NO_COLOR: '1' },
    encoding: 'utf8', timeout: 60_000,
  });
  let r = add('someone@else.com', 'b@x.com', '--as', 'b');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /signed in as someone@else\.com, not b@x\.com, so that was undone/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.claude-pool-b', '.claude.json'), 'utf8')).oauthAccount, undefined);
  r = add('b@x.com', 'b@x.com', '--as', 'b');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /b@x\.com is a spare, in ~\/\.claude-pool-b/);
  r = add('b@x.com', 'b@x.com');
  assert.match(r.stdout, /already a spare here/);
  // Its sign-in runs out in an hour: adding it again signs it in again, in the same spare.
  const creds = path.join(root, '.claude-pool-b', '.credentials.json');
  fs.writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: 'at', refreshToken: 'rt-old', refreshTokenExpiresAt: Date.now() + 3600e3 } }));
  r = add('b@x.com', 'b@x.com');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /b@x\.com is a spare, in ~\/\.claude-pool-b/);
  assert.equal(JSON.parse(fs.readFileSync(creds, 'utf8')).claudeAiOauth.refreshToken, 'rt-b@x.com');
  r = add('main@x.com', 'main@x.com');
  assert.match(r.stdout, /is what ~\/\.claude is signed into now/, 'the account in use needs no spare yet');
});

test('two machines running low together take different spares when the best are equally free', () => {
  const root = scratch();
  const out = inChild(root, `${SETUP}
    const { machine } = await import('${SRC}replica.js');
    db().prepare("DELETE FROM utilization WHERE account_uuid IN ('B', 'C')").run();   // B and C both untouched: equally free
    reading('A', 'five_hour', 95, now + 3 * HOUR);
    const pick = () => F.plan(api.overview(), api.liveSessions()).entries[0].target.label;
    const alone = pick();
    // Another machine joins whose id sorts before this one's: this one takes the next turn.
    db().prepare("INSERT INTO sync_machines (machine_id, name) VALUES ('000000000000', 'other')").run();
    const second = pick();
    return { alone, second, me: machine().id > '000000000000' };
  `);
  assert.equal(out.me, true);
  assert.notEqual(out.alone, out.second, 'each machine its own turn');
  assert.deepEqual([out.alone, out.second].sort(), ['b@x.com', 'c@x.com']);
});

test('a preferred account is switched to while it has room, and the best by room after', () => {
  const root = scratch();
  const out = inChild(root, `${SETUP}
    reading('A', 'five_hour', 95, now + 3 * HOUR);
    const pick = () => { const t = F.plan(api.overview(), api.liveSessions()).entries[0].target; return t && [t.label, t.pinned]; };
    const byRoom = pick();
    const other = byRoom[0] === 'b@x.com' ? 'c@x.com' : 'b@x.com';
    F.setFailover({ prefer: other.toUpperCase() });
    const preferred = pick();
    // The pick runs low: back to choosing by room.
    db().prepare("UPDATE utilization SET pct = 92 WHERE account_uuid = ? AND limit_type = 'five_hour'").run(other === 'b@x.com' ? 'B' : 'C');
    const full = pick();
    F.setFailover({ prefer: null });
    return { byRoom, other, preferred, full, cleared: F.failoverSettings().prefer };
  `);
  assert.equal(out.byRoom[1], false);
  assert.deepEqual(out.preferred, [out.other, true]);
  assert.deepEqual(out.full, [out.byRoom[0], false]);
  assert.equal(out.cleared, null);
});

// Today's outage, as it happened: ~/.claude is switched to an account whose
// weekly window resets at the same hour as another's, fills it in minutes, and
// is refused. Its readings must count as its own, and failover must move on.
const SAME_RESET = `${SETUP}
  const week = now + 4 * 86400e3;
  // C has a week of history on this weekly window, from before; B's resets at the same hour.
  db().prepare("INSERT INTO utilization (ts, session_id, config_dir, account_uuid, limit_type, pct, resets_at) VALUES (?, 'old-c', '/elsewhere', 'C', 'seven_day', 60, ?)").run(now - 2 * 86400e3, week);
  db().prepare("INSERT INTO account_observations (ts, config_dir, account_uuid, email, source) VALUES (?, ?, 'A', 'a@x.com', 'watch'), (?, ?, 'B', 'b@x.com', 'watch')")
    .run(now - 3 * HOUR, main, now - 20 * MIN, main);
  db().prepare("INSERT INTO switches (ts, profile, from_account, to_account, spare, status) VALUES (?, ?, 'A', 'B', 'x', 'switched')").run(now - 20 * MIN, main);
  // ~/.claude is on B now.
  const b = S.readSignin({ dir: path.join(HOME, '.claude-pool-b'), isDefault: false });
  fs.writeFileSync(path.join(HOME, '.claude.json'), JSON.stringify({ oauthAccount: account('B', 'b@x.com'), userID: 'me' }));
  const own = (ts, type, pct, resetsAt, sid = 'sess-1') => db().prepare("INSERT INTO utilization (ts, session_id, config_dir, account_uuid, limit_type, pct, resets_at) VALUES (?, ?, ?, 'C', ?, ?, ?)").run(ts, sid, main, type, pct, resetsAt);
`;

test('a profile’s own readings say how full its account is, whatever account they were matched to', () => {
  const root = scratch();
  const out = inChild(root, `${SAME_RESET}
    own(now - 10 * MIN, 'seven_day', 19, week); own(now - 10 * MIN, 'five_hour', 95, now + 4 * HOUR);
    const A = await import('${SRC}accounts.js');
    A.attributeEvents({ all: true });
    const owner = db().prepare("SELECT account_uuid a FROM utilization WHERE session_id = 'sess-1' AND limit_type = 'five_hour'").get().a;
    F.setFailover({ mode: 'auto', at: 90 });
    const e = F.plan(api.overview(), api.liveSessions()).entries[0];
    return { owner, label: e.label, level: e.level, measured: e.measured, due: e.due };
  `);
  assert.equal(out.owner, 'B', 'read in a profile watched on B for 10 minutes: B’s, not C’s');
  assert.deepEqual([out.label, Math.round(out.level), out.measured, out.due], ['b@x.com', 95, true, true]);
});

test('refused right after a switch, it switches again at once, never back to the spent account, and past a spare that fails', () => {
  const root = scratch();
  const out = inChild(root, `${SAME_RESET}
    // A third spare, D, to fall back on.
    db().prepare("INSERT INTO accounts (account_uuid, email, last_seen) VALUES ('D', 'd@x.com', ?)").run(now);
    const d = F.makeSpare('d@x.com');
    S.writeSignin(d, { oauth: token('D'), account: account('D', 'd@x.com') });
    db().prepare("INSERT INTO limit_events (ts, session_id, account_uuid, limit_type, resets_at, status, config_dir) VALUES (?, 'sess-1', 'C', 'five_hour', ?, 'rejected', ?)")
      .run(now - 5 * MIN, Math.round((now + 4 * HOUR) / 1000), main);
    (await import('${SRC}accounts.js')).attributeEvents({ all: true });
    F.setFailover({ mode: 'auto', at: 90 });
    const p = F.plan(api.overview(), api.liveSessions()).entries[0];
    // The first choice's spare has lost its token, though it still names its account: the next one is used.
    fs.rmSync(path.join(p.target.dir, '.credentials.json'));
    const made = F.runFailover(api.overview(), api.liveSessions());
    const now2 = F.plan(api.overview(), api.liveSessions());
    return {
      first: [p.label, p.out, p.due, p.target.label, p.then.map((t) => t.label)],
      made: made.map((m) => m.status),
      on: read(path.join(HOME, '.claude.json')).oauthAccount.emailAddress,
      spentB: !now2.entries[0].then.concat(now2.entries[0].target ?? []).some((t) => t.label === 'b@x.com'),
    };
  `);
  assert.equal(out.first[0], 'b@x.com');
  assert.equal(out.first[1], true, 'refused in the profile: out');
  assert.equal(out.first[2], true);
  assert.deepEqual(out.made, ['failed', 'switched'], 'the next spare is tried when one fails');
  assert.notEqual(out.on, 'b@x.com');
  assert.equal(out.spentB, true, 'B is not offered again before it resets');
});

test('refused, with the one spare that has real room failing to switch to: one with less room beats staying refused', () => {
  const root = scratch();
  const out = inChild(root, `${SETUP}
    db().prepare("UPDATE utilization SET pct = 92 WHERE account_uuid = 'C' AND limit_type = 'five_hour'").run();   // C: too low to pick while B has room
    db().prepare("INSERT INTO limit_events (ts, session_id, account_uuid, limit_type, resets_at, status, config_dir) VALUES (?, 'sess-1', 'A', 'five_hour', ?, 'rejected', ?)")
      .run(now - MIN, Math.round((now + 4 * HOUR) / 1000), main);
    F.setFailover({ mode: 'auto', at: 90 });
    const p = F.plan(api.overview(), api.liveSessions()).entries[0];
    fs.rmSync(path.join(p.target.dir, '.credentials.json'));   // B's spare lost its token
    const made = F.runFailover(api.overview(), api.liveSessions());
    return { out: p.out, target: p.target.label, then: p.then.map((t) => t.label), made: made.map((m) => m.status), on: read(path.join(HOME, '.claude.json')).oauthAccount.emailAddress };
  `);
  assert.equal(out.out, true, 'refused in the profile');
  assert.equal(out.target, 'b@x.com');
  assert.deepEqual(out.then, [], 'C is not offered while B has room');
  assert.deepEqual(out.made, ['failed', 'switched']);
  assert.equal(out.on, 'c@x.com');
});

test('room on a bigger plan counts for more, and it says when another account is needed', () => {
  const root = scratch();
  const out = inChild(root, `${SETUP}
    reading('A', 'five_hour', 95, now + 3 * HOUR);
    // B: 80% free on a Max 20x. C: untouched, but a small plan.
    db().prepare("UPDATE accounts SET rate_limit_tier = 'default_claude_max_20x' WHERE account_uuid = 'B'").run();
    db().prepare("DELETE FROM utilization WHERE account_uuid = 'C'").run();
    const big = F.plan(api.overview(), api.liveSessions()).entries[0].target.label;
    // Both spares full: nothing to switch to, and a notice saying what to do.
    db().prepare("UPDATE utilization SET pct = 99 WHERE account_uuid = 'B' AND limit_type = 'five_hour'").run();
    reading('C', 'five_hour', 99, now + 3 * HOUR);
    const p = F.plan(api.overview(), api.liveSessions());
    return { big, target: p.entries[0].target, notices: p.notices };
  `);
  assert.equal(out.big, 'b@x.com');
  assert.equal(out.target, null);
  assert.equal(out.notices[0].level, 'bad');
  assert.match(out.notices[0].fix, /claude-tracker pool add/);
});

test('a spare whose sign-in has run out, or that Claude Code logged out, is never switched to, and it says which to sign in again', () => {
  const root = scratch();
  const out = inChild(root, `${SETUP}
    reading('A', 'five_hour', 95, now + 3 * HOUR);
    F.setFailover({ mode: 'auto', at: 90 });
    const put = (who, oauth) => fs.writeFileSync(path.join(HOME, '.claude-pool-' + who, '.credentials.json'), JSON.stringify({ claudeAiOauth: oauth }));
    // B has the most room, but its refresh token ran out an hour ago: every session switched to it would be logged out.
    put('b', { ...token('B'), refreshTokenExpiresAt: now - HOUR });
    // C still works, for two more days.
    put('c', { ...token('C'), refreshTokenExpiresAt: now + 48 * HOUR });
    // D was refused a refresh while in use, and Claude Code emptied both its tokens.
    db().prepare("INSERT INTO accounts (account_uuid, email, last_seen) VALUES ('D', 'd@x.com', ?)").run(now);
    S.writeSignin(F.makeSpare('d@x.com'), { oauth: { ...token('D'), accessToken: '', refreshToken: '', expiresAt: 0, refreshTokenExpiresAt: now + 20 * 24 * HOUR }, account: account('D', 'd@x.com') });
    reading('D', 'five_hour', 0, now + 2 * HOUR);
    const p = F.plan(api.overview(), api.liveSessions());
    const made = F.runFailover(api.overview(), api.liveSessions());
    return { target: p.entries[0].target?.label, tries: p.entries[0].tries.map((t) => t.label), made: made.map((m) => [m.status, m.to_account]),
      notices: p.notices, on: read(path.join(HOME, '.claude.json')).oauthAccount.emailAddress };
  `);
  assert.equal(out.target, 'c@x.com');
  assert.deepEqual(out.tries, ['c@x.com'], 'neither B nor D is ever tried');
  assert.deepEqual(out.made, [['switched', 'C']]);
  assert.equal(out.on, 'c@x.com');
  const renew = out.notices.find((n) => /run out/.test(n.text));
  assert.equal(renew?.level, 'bad', JSON.stringify(out.notices));
  assert.match(renew.text, /b@x\.com \(ran out\)/);
  assert.match(renew.text, /c@x\.com \(runs out /);
  assert.match(renew.text, /d@x\.com \(ran out\)/);
  assert.equal(renew.fix, 'claude-tracker pool add b@x.com --long && claude-tracker pool add c@x.com --long && claude-tracker pool add d@x.com --long');
  assert.ok(!out.notices.some((n) => /no longer holds/.test(n.text)), 'said once, as run out');
});

test('a profile moves off its sign-in before the refresh token runs out, and at once once Claude Code has logged it out', () => {
  const soon = inChild(scratch(), `${SETUP}
    reading('A', 'five_hour', 10, now + 3 * HOUR);   // hardly used
    F.setFailover({ mode: 'auto', at: 90 });
    fs.writeFileSync(path.join(main, '.credentials.json'), JSON.stringify({ claudeAiOauth: { ...token('A'), refreshTokenExpiresAt: now + 30 * MIN } }));
    const e = F.plan(api.overview(), api.liveSessions()).entries[0];
    const made = F.runFailover(api.overview(), api.liveSessions());
    return { due: e.due, made: made.map((m) => [m.status, m.to_account]), on: read(path.join(HOME, '.claude.json')).oauthAccount.emailAddress };
  `);
  assert.deepEqual(soon, { due: true, made: [['switched', 'B']], on: 'b@x.com' });

  const gone = inChild(scratch(), `${SETUP}
    reading('A', 'five_hour', 10, now + 3 * HOUR);
    F.setFailover({ mode: 'auto', at: 90 });
    // A refresh refused: Claude Code empties both tokens, keeps the account's details, and every session says "Login expired".
    fs.writeFileSync(path.join(main, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: 0, refreshTokenExpiresAt: now - MIN }, mcpOAuth: { linear: { accessToken: 'mcp' } } }));
    const e = F.plan(api.overview(), api.liveSessions()).entries[0];
    const made = F.runFailover(api.overview(), api.liveSessions());
    return { due: e.due, made: made.map((m) => [m.status, m.to_account, m.error]), store: read(path.join(main, '.credentials.json')),
      spareA: read(path.join(HOME, '.claude-pool-a', '.credentials.json')) };
  `);
  assert.equal(gone.due, true);
  assert.deepEqual(gone.made, [['switched', 'B', null]]);
  assert.equal(gone.store.claudeAiOauth.refreshToken, 'rt-B');
  assert.deepEqual(gone.store.mcpOAuth, { linear: { accessToken: 'mcp' } }, "the profile's other tokens stay");
  assert.equal(gone.spareA?.claudeAiOauth, undefined, 'nothing dead is kept to be switched back to');
});

test('a year-long token from claude setup-token is a spare like any other: switched to, and away from, as it is', () => {
  const root = scratch();
  const out = inChild(root, `${SETUP}
    reading('A', 'five_hour', 95, now + 3 * HOUR);
    F.setFailover({ mode: 'auto', at: 90 });
    // D: a long-lived token - no refresh token, no expiry for Claude Code to refresh at - and the most room.
    db().prepare("INSERT INTO accounts (account_uuid, email, org_uuid, rate_limit_tier, last_seen) VALUES ('D', 'd@x.com', 'org-D', 'default_claude_max_20x', ?)").run(now);
    reading('D', 'five_hour', 0, now + 2 * HOUR);
    const tok = 'sk-ant-oat01-' + 'd'.repeat(95);
    await F.addToken('d@x.com', tok, { check: false });
    const spareD = F.spares().find((s) => s.for === 'd@x.com');
    const target = F.plan(api.overview(), api.liveSessions()).entries[0].target?.label;
    const first = F.runFailover(api.overview(), api.liveSessions()).map((m) => [m.status, m.to_account, m.error]);
    const onD = { store: read(path.join(main, '.credentials.json')), account: read(path.join(HOME, '.claude.json')).oauthAccount.accountUuid };
    // D runs low in its turn: its token goes back into its spare as it is, and B takes over.
    db().prepare("UPDATE utilization SET pct = 96 WHERE account_uuid = 'D'").run();
    db().prepare('UPDATE switches SET ts = ts - 60000').run();   // past the settling time
    const second = F.runFailover(api.overview(), api.liveSessions()).map((m) => [m.status, m.to_account, m.error]);
    return { spareD, target, first, onD, second, main: read(path.join(main, '.credentials.json')), back: read(path.join(spareD.dir, '.credentials.json')) };
  `);
  assert.equal(out.spareD.accountUuid, 'D');
  assert.ok(Math.abs(out.spareD.runsOutAt - (Date.now() + 365 * 86400e3)) < 600e3, 'it runs out a year on');
  assert.equal(out.target, 'd@x.com');
  assert.deepEqual(out.first, [['switched', 'D', null]]);
  assert.equal(out.onD.account, 'D');
  assert.match(out.onD.store.claudeAiOauth.accessToken, /^sk-ant-oat01-d+$/);
  assert.deepEqual([out.onD.store.claudeAiOauth.refreshToken, out.onD.store.claudeAiOauth.expiresAt, out.onD.store.claudeAiOauth.subscriptionType], [null, null, 'max']);
  assert.deepEqual(out.onD.store.mcpOAuth, { linear: { accessToken: 'mcp' } }, "the profile's other tokens stay");
  assert.deepEqual(out.second, [['switched', 'B', null]]);
  assert.equal(out.main.claudeAiOauth.refreshToken, 'rt-B');
  assert.equal(out.back.claudeAiOauth.accessToken, out.onD.store.claudeAiOauth.accessToken, 'the token is back in its spare');
});

test('pool add --long keeps a token only once Claude runs on it, and pool import hands every token to another machine', () => {
  const root = scratch(), other = scratch();
  for (const r of [root, other]) {
    fs.mkdirSync(path.join(r, '.claude', 'projects'), { recursive: true });
    fs.writeFileSync(path.join(r, '.claude', 'settings.json'), '{}');
    fs.writeFileSync(path.join(r, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'main', emailAddress: 'main@x.com' } }));
  }
  inChild(root, `db().prepare("INSERT INTO accounts (account_uuid, email, org_uuid, rate_limit_tier, last_seen) VALUES ('B', 'b@x.com', 'org-B', 'default_raven', ?)").run(now); return 1;`);
  // Claude Code, as far as this goes: setup-token draws $SCREEN, a real one with its token swapped for a
  // made-up one; -p runs on any token but a "bad" one, and says when the account's week resets.
  const fake = path.join(root, 'claude');
  fs.writeFileSync(fake, `#!/bin/sh
case "$1" in
  setup-token) if [ -n "$SCREEN" ]; then cat "$SCREEN"; else printf ' Store this token securely.\\n'; fi ;;
  -p) case "$CLAUDE_CODE_OAUTH_TOKEN" in *bad*) exit 1 ;; esac
      [ -n "$WEEK" ] && printf '{"type":"rate_limit_event","rate_limit_info":{"status":"%s","rateLimitType":"seven_day","resetsAt":%s}}\\n' "\${LIMIT:-allowed}" "$WEEK"
      [ "$LIMIT" = rejected ] && exit 1
      printf '{"type":"result","subtype":"success","is_error":false,"result":"ok"}\\n' ;;
esac
`, { mode: 0o755 });
  const cli = (home, args, input = '', env = {}) => spawnSync(process.execPath, [CLI, 'pool', ...args], {
    env: { ...process.env, HOME: home, CLAUDE_TRACKER_DIR: path.join(home, 'data'), CLAUDE_TRACKER_CLAUDE: fake, CLAUDE_CONFIG_DIR: '', NO_COLOR: '1', ...env },
    encoding: 'utf8', input, timeout: 60_000,
  });
  const good = 'sk-ant-oat01-' + 'x'.repeat(60) + 'good';
  let r = cli(root, ['add', 'b@x.com', '--token', 'not-a-token']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not a long-lived token/);
  r = cli(root, ['add', 'b@x.com', '--token', good.replace('good', 'bad0')]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /could not run on that token/);
  assert.equal(fs.existsSync(path.join(root, '.claude-pool-b')), false, 'nothing kept');
  // Where script(1) cannot be run, the token is pasted - wrapped by the terminal, so as two lines.
  r = cli(root, ['add', 'b@x.com', '--long'], `${good.slice(0, 50)}\n${good.slice(50)}\n`, { PATH: '/nonexistent' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /b@x\.com is a spare for a year, in ~\/\.claude-pool-b/);
  // Otherwise it is read off what setup-token drew - the screen of a real run, where Claude Code moves
  // the cursor down a row rather than writing a line break: nothing to copy.
  fs.rmSync(path.join(root, '.claude-pool-b'), { recursive: true });
  const shown = 'sk-ant-oat01-' + 'FakeToken_0123456789-abcdefghij'.repeat(4).slice(0, 95);
  r = cli(root, ['add', 'b@x.com', '--long'], '', { SCREEN: path.join(import.meta.dirname, 'fixtures', 'setup-token-screen.txt') });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /Paste the token/);
  assert.match(r.stdout, /b@x\.com is a spare for a year, in ~\/\.claude-pool-b/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.claude-pool-b', '.credentials.json'), 'utf8')).claudeAiOauth.accessToken, shown);
  // The browser signs in as whoever is signed in to claude.ai there. A token whose week resets when
  // another account's does is that account's: refused, unless it is said to be right.
  const hour = 3600e3, week = 7 * 24 * hour, at = Date.UTC(2026, 9, 15, 6);
  inChild(root, `db().prepare("INSERT INTO accounts (account_uuid, email, org_uuid, rate_limit_tier, last_seen) VALUES ('C', 'c@x.com', 'org-C', 'default_claude_max_20x', ?)").run(now);
    const u = db().prepare("INSERT INTO utilization (ts, session_id, account_uuid, limit_type, pct, resets_at) VALUES (?, ?, ?, 'seven_day', 10, ?)");
    u.run(now, 's1', 'B', ${at}); u.run(now, 's2', 'C', ${at + 5 * hour}); return 1;`);
  fs.rmSync(path.join(root, '.claude-pool-b'), { recursive: true });
  r = cli(root, ['add', 'b@x.com', '--token', good], '', { WEEK: String((at + 5 * hour + 3 * week) / 1000) });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /that token is c@x\.com's, not b@x\.com's/);
  assert.equal(fs.existsSync(path.join(root, '.claude-pool-b')), false, 'nothing kept');
  r = cli(root, ['add', 'b@x.com', '--token', good, '--anyway'], '', { WEEK: String((at + 5 * hour + 3 * week) / 1000) });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /It is b@x\.com's/);
  // Its own week: said to be its own. Out of usage, it still answers with its limits, so it works.
  fs.rmSync(path.join(root, '.claude-pool-b'), { recursive: true });
  r = cli(root, ['add', 'b@x.com', '--token', good], '', { WEEK: String((at + 3 * week) / 1000), LIMIT: 'rejected' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /It is b@x\.com's: its week resets when b@x\.com's does/);
  const creds = JSON.parse(fs.readFileSync(path.join(root, '.claude-pool-b', '.credentials.json'), 'utf8')).claudeAiOauth;
  assert.deepEqual([creds.accessToken, creds.refreshToken, creds.subscriptionType, creds.rateLimitTier], [good, null, 'team', 'default_raven']);
  // The other machine has never seen b@x.com: the account comes with the token.
  const tokens = cli(root, ['tokens']).stdout;
  assert.equal(JSON.parse(tokens.trim()).email, 'b@x.com');
  r = cli(other, ['import'], tokens);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /✓ b@x\.com, in ~\/\.claude-pool-b/);
  const there = JSON.parse(fs.readFileSync(path.join(other, '.claude-pool-b', '.credentials.json'), 'utf8'));
  assert.equal(there.claudeAiOauth.accessToken, good);
  assert.equal(JSON.parse(fs.readFileSync(path.join(other, '.claude-pool-b', '.claude.json'), 'utf8')).oauthAccount.accountUuid, 'B');
  r = cli(other, ['import'], tokens);
  assert.match(r.stdout, /b@x\.com: already here/);
});

test('pool add --long signs an account new here in first, so its token is known to be its, in the spare named', () => {
  const root = scratch();
  fs.mkdirSync(path.join(root, '.claude', 'projects'), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude', 'settings.json'), '{}');
  fs.writeFileSync(path.join(root, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'main', emailAddress: 'main@x.com' } }));
  // Claude Code, as far as this goes: the browser login signs in as $AS; setup-token draws no token, so it is pasted.
  const fake = path.join(root, 'claude');
  fs.writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
  "auth login") printf '{"oauthAccount":{"accountUuid":"u-%s","emailAddress":"%s","organizationUuid":"org-n"}}' "$AS" "$AS" > "$CLAUDE_CONFIG_DIR/.claude.json"
                printf '{"claudeAiOauth":{"accessToken":"at","refreshToken":"rt","rateLimitTier":"default_claude_max_20x"}}' > "$CLAUDE_CONFIG_DIR/.credentials.json" ;;
  "setup-token "*) printf ' Store this token securely.\\n' ;;
  "-p "*) printf '{"type":"result","subtype":"success","is_error":false,"result":"ok"}\\n' ;;
esac
`, { mode: 0o755 });
  const good = 'sk-ant-oat01-' + 'n'.repeat(80);
  const add = (as) => spawnSync(process.execPath, [CLI, 'pool', 'add', 'new@x.com', '--long', '--as', 'nova'], {
    env: { ...process.env, HOME: root, CLAUDE_TRACKER_DIR: path.join(root, 'data'), CLAUDE_TRACKER_CLAUDE: fake, AS: as, CLAUDE_CONFIG_DIR: '', NO_COLOR: '1', PATH: '/nonexistent' },
    encoding: 'utf8', input: `${good}\n`, timeout: 60_000,
  });
  const spare = path.join(root, '.claude-pool-nova');
  let r = add('someone@else.com');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /new@x\.com is new on this machine/);
  assert.match(r.stderr, /signed in as someone@else\.com, not new@x\.com, so that was undone/);
  assert.doesNotMatch(r.stdout, /year-long token/, 'no token is asked for while its account is not known');
  r = add('new@x.com');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /new@x\.com is a spare for a year, in ~\/\.claude-pool-nova/);
  const creds = JSON.parse(fs.readFileSync(path.join(spare, '.credentials.json'), 'utf8')).claudeAiOauth;
  assert.deepEqual([creds.accessToken, creds.refreshToken, creds.rateLimitTier], [good, null, 'default_claude_max_20x']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(spare, '.claude.json'), 'utf8')).oauthAccount,
    { accountUuid: 'u-new@x.com', emailAddress: 'new@x.com', organizationUuid: 'org-n' });
  // Known now: adding it again goes straight to the token, in the same spare.
  r = add('new@x.com');
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /is new on this machine/);
  assert.match(r.stdout, /in ~\/\.claude-pool-nova/);
});

test('when every account is nearly used up, each runs to the end before the next', () => {
  const root = scratch();
  const out = inChild(root, `${SETUP}
    // B has 12% left, C 7%: neither has the room a switch at 90% wants.
    db().prepare("UPDATE utilization SET pct = 88 WHERE account_uuid = 'B' AND limit_type = 'five_hour'").run();
    db().prepare("UPDATE utilization SET pct = 93 WHERE account_uuid = 'C' AND limit_type = 'five_hour'").run();
    F.setFailover({ mode: 'auto', at: 90 });
    const at = (pct) => {
      db().prepare("DELETE FROM utilization WHERE account_uuid = 'A'").run();
      reading('A', 'five_hour', pct, now + 3 * HOUR);
      const e = F.plan(api.overview(), api.liveSessions()).entries[0];
      return [e.at, e.due, e.target?.label ?? null, e.then.map((t) => t.label)];
    };
    return { at50: at(50), at92: at(92), at98: at(98), notice: F.plan(api.overview(), api.liveSessions()).notices[0] };
  `);
  assert.deepEqual(out.at50, [98, false, 'b@x.com', ['c@x.com']], 'what it will move to, though both have less left than A now');
  assert.deepEqual(out.at92, [98, false, 'b@x.com', ['c@x.com']], 'past 90%, it keeps going');
  assert.deepEqual(out.at98, [98, true, 'b@x.com', ['c@x.com']], 'at 98% it moves to the one with the most left');
  assert.equal(out.notice.level, 'bad');
  assert.match(out.notice.text, /nearly used up/);
});

test('accounts export as a spreadsheet, with blank phone and card columns, and nothing a spreadsheet would run', () => {
  const root = scratch();
  const out = inChild(root, `${SETUP}
    db().prepare("UPDATE accounts SET display_name = '=HYPERLINK(\\"x\\")', rate_limit_tier = 'default_claude_max_20x', org_name = 'Acme, Inc.', subscription_at = '2026-01-02T00:00:00Z', billing_type = 'stripe_subscription' WHERE account_uuid = 'B'").run();
    const X = await import('${SRC}export.js');
    const r = X.exportAccounts(path.join(HOME, 'out.csv'));
    return { r, csv: fs.readFileSync(r.file, 'utf8') };
  `);
  const lines = out.csv.trimEnd().split('\r\n');
  const head = lines[0].split(',');
  assert.ok(head.includes('Phone number') && head.includes('Payment card'));
  assert.equal(out.r.count, 3);
  const b = lines.find((l) => l.startsWith('b@x.com'));
  assert.match(b, /^b@x\.com,"'=HYPERLINK\(""x""\)",,,Max 20x,"Acme, Inc\.",Card subscription \(Stripe\),/);
  assert.ok(lines.slice(1).every((l) => l.split(',').length >= head.length), 'every row has every column');
});
