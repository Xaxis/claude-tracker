import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fakeBrowser, fakeOverlook } from '../fakes/overlook.js';
import { publicHalf, sign } from '../src/release.js';

/*
 * connect.sh as a person runs it: piped from curl into dash and bash, at a
 * terminal (a tmux pane), in a home of its own. Only the programs in `bin` are on
 * its PATH. git, node, systemctl and launchctl there are stand-ins that say they
 * were run: git's settings take GitHub's address to a clone here, and the two
 * service managers start the tracker as the real ones would. Nothing is
 * installed in, or started by, the machine's own.
 */
const REPO = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRIPT = fs.readFileSync(path.join(REPO, 'connect.sh'), 'utf8');
const which = (c) => spawnSync('sh', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim();
// CONNECT_SHELLS: others to try it with, such as a bash 3.2, by path.
const SHELLS = [...['dash', 'bash'].map(which).filter(Boolean), ...(process.env.CONNECT_SHELLS ?? '').split(':').filter(Boolean)];
const skip = ((!which('tmux') || !which('curl')) && 'needs tmux and curl') || (process.platform !== 'linux' && 'its stand-ins are for Linux');
const opts = { skip, timeout: 240_000 };
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ct-connect-')));
const sock = path.join(root, 'tmux.sock'), FROM = 'https://github.com/Xaxis/claude-tracker';
const TOOLS = ['sh', 'bash', 'cat', 'mkdir', 'mv', 'rm', 'ln', 'readlink', 'sed', 'id', 'sleep', 'ps', 'du', 'env', 'ls', 'curl', 'tmux', 'nohup'];
const tmux = (...a) => spawnSync('tmux', ['-S', sock, '-f', '/dev/null', ...a], { encoding: 'utf8' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The machine's own units, its own tracker's folder and what it is running: the same after as before. */
const real = () => JSON.stringify([path.join(os.userInfo().homedir, '.config', 'systemd', 'user'), path.join(os.userInfo().homedir, 'Library', 'LaunchAgents')].map((d) => { try { return fs.readdirSync(d).sort().map((f) => [f, fs.lstatSync(path.join(d, f)).mtimeMs]); } catch { return null; } })
  .concat([(() => { try { const d = path.join(os.userInfo().homedir, '.claude', 'tracker'); return [fs.readdirSync(d).filter((f) => !/tmp|-wal|-shm|-journal/.test(f)).sort(), fs.existsSync(path.join(d, 'link')), fs.statSync(path.join(d, 'owner.key')).mtimeMs]; } catch { return null; } })(),
    spawnSync('systemctl', ['--user', 'show', 'claude-tracker.service', '-p', 'MainPID', '-p', 'LoadState'], { encoding: 'utf8' }).stdout]));
const before = real();

let O, pat, site, served = SCRIPT, n = 0, port = 28600 + (process.pid % 300);
const homes = [];
process.on('exit', () => { homes.forEach((h) => h.stop()); tmux('kill-server'); fs.rmSync(root, { recursive: true, force: true }); });
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => process.exit(1));

// What GitHub would give: this checkout as it stands, as one commit on main.
const source = path.join(root, 'source');
const git = (...a) => execFileSync('git', ['-C', source, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
function commit(change = () => {}) { change(); git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', 'x'); return git('rev-parse', 'HEAD'); }

test.before(async () => {
  if (skip) return;
  fs.mkdirSync(source);
  for (const f of ['bin', 'src', 'web', 'package.json', 'release-keys.json', 'connect.sh', 'README.md']) fs.cpSync(path.join(REPO, f), path.join(source, f), { recursive: true });
  git('init', '-q', '-b', 'main');
  commit();
  O = await fakeOverlook();
  pat = fakeBrowser();
  O.browsers.push(pat);
  site = http.createServer((req, res) => res.end(served));
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
});
test.after(async () => { if (skip) return; homes.forEach((h) => h.stop()); tmux('kill-server'); site.close(); await O.close(); });

/** A machine: a home and a PATH, with every stand-in but those in `without`. */
function machine({ without = [], os: uname = 'Linux', node = process.versions.node, managed = true, more = {} } = {}) {
  const home = path.join(root, `h${++n}`), bin = path.join(root, `bin${n}`), ran = path.join(root, `ran${n}`), pids = path.join(root, `pids${n}`);
  fs.mkdirSync(home); fs.mkdirSync(bin);
  const put = (name, text) => { if (!without.includes(name)) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${ran}'\n${text}\n`, { mode: 0o755 }); };
  for (const t of TOOLS) if (!without.includes(t) && which(t)) fs.symlinkSync(which(t), path.join(bin, t));
  fs.writeFileSync(path.join(home, '.gitconfig'), `[url "file://${source}"]\n\tinsteadOf = ${FROM}\n`);
  put('uname', `echo ${uname}`);
  put('git', `exec '${which('git')}' "$@"`);
  put('node', node === process.versions.node ? `exec '${process.execPath}' "$@"` : `case "$1" in -v) echo v${node} ;; *) exit 1 ;; esac`);
  // Starts what the unit, or the agent, says to run, once the one before has stopped.
  const start = `[ ! -f '${pids}' ] || { kill $(cat '${pids}') 2>/dev/null; sleep 1; }; echo $! > /dev/null; nohup sh -c "echo \\$\\$ > '${pids}'; exec $cmd" > '${ran}.service' 2>&1 &`;
  put('systemctl', `[ '${managed}' = true ] || { echo 'Failed to connect to bus' >&2; exit 1; }
unit="$HOME/.config/systemd/user/claude-tracker.service"
case "$*" in
  *restart*) cmd=$(sed -n 's/^ExecStart=//p' "$unit" | sed 's/"/'"'"'/g'); ${start} ;;
  *disable*) [ ! -f '${pids}' ] || kill $(cat '${pids}') ;;
esac`);
  if (uname === 'Darwin') {
    put('launchctl', `[ '${managed}' = true ] || exit 1
case "$1" in
  print) case "$2" in */local.claude-tracker) [ -f '${pids}' ] && kill -0 $(cat '${pids}') 2>/dev/null ;; esac ;;
  bootout) [ ! -f '${pids}' ] || kill $(cat '${pids}') ;;
  bootstrap) cmd="env -u NODE_OPTIONS $(sed -n '/ProgramArguments/,/<\\/array>/s/.*<string>\\(.*\\)<\\/string>.*/'"'"'\\1'"'"'/p' "$3" | while read -r a; do printf '%s ' "$a"; done)"; ${start} ;;
esac`);
    fs.writeFileSync(path.join(root, 'mac.mjs'), "Object.defineProperty(process, 'platform', { value: 'darwin' });");
    more = { NODE_OPTIONS: `--import ${path.join(root, 'mac.mjs')}`, ...more };
  }
  const env = { HOME: home, PATH: bin, CLAUDE_TRACKER_PORT: String(port += 25), CLAUDE_TRACKER_NOTIFY: '0', CLAUDE_TRACKER_LINK_MS: '100', TERM: 'xterm', LANG: 'C.UTF-8', ...more };
  const m = {
    home, bin, env,
    ran: () => { try { return fs.readFileSync(ran, 'utf8'); } catch { return ''; } },
    stop: () => { try { process.kill(Number(fs.readFileSync(pids, 'utf8')), 'SIGKILL'); } catch { /* not up */ } },
    /** All that is in the home but what a person had there. */
    files: () => fs.readdirSync(home, { recursive: true }).filter((f) => f !== '.gitconfig' && !f.startsWith('.tmux')).sort(),
    /** The line Overlook shows, pasted into a terminal; `text()` is what is on it. */
    paste(shell = SHELLS[0], args = [pat.id, '--to', O.url]) {
      const name = `p${++n}`, f = path.join(root, `${name}.sh`);
      const vars = Object.entries(env).map(([k, v]) => `${k}='${v}'`).join(' ');
      fs.writeFileSync(f, `trap : INT\ncurl -fsSL http://127.0.0.1:${site.address().port}/connect | '${shell}' -s -- ${args.map((a) => `'${a}'`).join(' ')}\necho "ended $?"\nsleep 600\n`);
      tmux('new-session', '-d', '-s', name, '-x', '130', '-y', '90', `exec env -i ${vars} sh '${f}'`);
      const text = () => tmux('capture-pane', '-p', '-t', `=${name}:`).stdout.trimEnd();
      return {
        text, key: (k) => tmux('send-keys', '-t', `=${name}:`, k), type: (s) => tmux('send-keys', '-t', `=${name}:`, s, 'Enter'),
        async sees(re, ms = 90_000) {
          for (const end = Date.now() + ms; Date.now() < end;) { if (re.test(text())) return text(); await sleep(50); }
          throw new Error(`waited for ${re}:\n${text()}\n${m.ran()}`);
        },
      };
    },
  };
  homes.push(m);
  return m;
}
/** From the code to connected. */
async function connected(t) {
  await t.sees(/BKTR-WQZM/);
  O.approve();
  await t.sees(/Connect this machine to it\? \[y\/N\]/);
  t.type('y');
  return t.sees(/ended \d/);
}

for (const shell of SHELLS) {
  test(`${shell}: from the pasted line to connected, then again`, opts, async () => {
    const m = machine();
    O.request = null;
    const t = m.paste(shell);
    const plan = await t.sees(/Go ahead\? \[y\/N\]/);
    for (const re of [/from https:\/\/github\.com\/Xaxis\/claude-tracker\n\s+into ~\/claude-tracker/, /in ~\/\.local\/bin/, /systemd user service/, /no sudo/]) assert.match(plan, re);
    assert.deepEqual(m.files(), [], 'nothing before the yes');
    assert.doesNotMatch(m.ran(), /git clone|enable|restart/);
    t.type('y');
    const text = await connected(t);
    assert.match(text, /Connected to Acme/);
    assert.match(text, /ended 0/);
    assert.match(text, /does not update itself.*\n\s+~\/\.local\/bin\/claude-tracker update on/);
    assert.match(text, /To remove all of it:\n\s+~\/\.local\/bin\/claude-tracker unlink\n.*service uninstall\n\s+rm -rf ~\/\.local\/bin\/claude-tracker ~\/claude-tracker ~\/\.claude\/tracker/);
    if (process.env.CONNECT_SHOW) console.log(text);
    for (const end = Date.now() + 20_000; !O.now.level && Date.now() < end;) await sleep(50);
    assert.equal(O.now.level, 'conversation', 'its service reports');
    assert.equal(fs.realpathSync(path.join(m.home, '.local', 'bin', 'claude-tracker')), path.join(m.home, 'claude-tracker', 'bin', 'cli.js'));
    assert.equal(fs.existsSync(path.join(m.home, 'claude-tracker', '.git', 'connect-unfinished')), false);
    assert.doesNotMatch(m.ran(), /npm|npx|sudo/);

    // Again: nothing is installed or changed, and it goes to link, which says it is linked.
    const ran = m.ran().length, unit = path.join(m.home, '.config', 'systemd', 'user', 'claude-tracker.service'), at = fs.statSync(unit).mtimeMs;
    const again = await m.paste(shell).sees(/ended \d/);
    assert.match(again, /on this machine already, at ~\/claude-tracker\. Nothing is installed or changed/);
    assert.match(again, /linked already, to Acme/);
    assert.doesNotMatch(again, /Go ahead/);
    assert.doesNotMatch(m.ran().slice(ran), /git |systemctl/);
    assert.equal(fs.statSync(unit).mtimeMs, at);
    Object.assign(O, { token: null, now: {} });
    m.stop();
  });
}

test('on a Mac it is a launchd agent', opts, async () => {
  const m = machine({ os: 'Darwin' });
  O.request = null;
  const t = m.paste();
  assert.match(await t.sees(/Go ahead/), /as a launchd agent/);
  t.type('yes');
  assert.match(await connected(t), /Connected to Acme/);
  assert.ok(fs.existsSync(path.join(m.home, 'Library', 'LaunchAgents', 'local.claude-tracker.plist')));
  assert.doesNotMatch(m.ran(), /systemctl|loginctl/);
  Object.assign(O, { token: null, now: {} });
  m.stop();
  const out = machine({ os: 'Darwin', managed: false });
  assert.match(await out.paste().sees(/ended 1/), /nobody is logged in at this Mac/);
  assert.deepEqual(out.files(), []);
});

test('what is missing is said, with what to run for it, and nothing is changed', opts, async () => {
  const cases = [
    [{ without: ['git'] }, [], /git, to get it[^]*install git with this system's own package manager/],
    [{ without: ['git', 'tmux'] }, ['apt-get'], /sudo apt-get install -y git[^]*sudo apt-get install -y tmux/],
    [{ without: ['node'] }, ['apt-get'], /Node\.js 22\.13 or newer, which it runs on:\n.*deb\.nodesource\.com\/setup_24\.x[^]*apt-get install -y nodejs/],
    [{ node: '20.11.1' }, ['dnf'], /This one is v20\.11\.1:\n.*rpm\.nodesource\.com[^]*dnf install -y nodejs/],
    [{ without: ['tmux'] }, ['pacman'], /tmux, which sessions have to run in[^]*sudo pacman -S tmux/],
    [{ without: ['node', 'tmux'], os: 'Darwin' }, ['brew'], /brew install node[^]*brew install tmux/],
    [{ without: ['git', 'node', 'tmux'], os: 'Darwin' }, [], /xcode-select --install[^]*macOS installer from https:\/\/nodejs\.org[^]*https:\/\/brew\.sh, then: brew install tmux/],
    [{ managed: false }, [], /systemd user service, and there is none[^]*systemd=true[^]*claude-tracker serve --no-tui/],
    [{ without: ['systemctl'] }, [], /systemd user service, and there is none/],
  ];
  for (const [how, tools, says] of cases) {
    const m = machine(how);
    for (const x of tools) fs.writeFileSync(path.join(m.bin, x), '#!/bin/sh\necho "ran it" >&2; exit 9\n', { mode: 0o755 });
    for (const shell of SHELLS) {
      const text = await m.paste(shell).sees(/ended \d/);
      assert.match(text, says, JSON.stringify(how));
      assert.match(text, /Nothing was changed/);
      assert.match(text, /ended 1/);
      assert.doesNotMatch(text, /Go ahead|ran it/);
    }
    assert.deepEqual(m.files(), [], JSON.stringify(how));
  }
});

test('a line not whole, a no, an agent, sudo and no terminal change nothing', opts, async () => {
  const m = machine();
  for (const bad of ['', pat.id.slice(0, 42), `${pat.id}x`, `${pat.id.slice(0, 42)};`]) assert.match(await m.paste(SHELLS[0], [bad]).sees(/ended 1/), /That line is not whole/);
  const t = m.paste();
  await t.sees(/Go ahead/);
  t.type('');
  assert.match(await t.sees(/ended 1/), /Nothing was done/);
  assert.match(await machine({ more: { CLAUDECODE: '1' } }).paste().sees(/ended 1/), /not for an agent/);
  assert.match(await machine({ more: { SUDO_USER: 'x' } }).paste().sees(/ended 1/), /without sudo/);
  // A key's id that begins with a dash is one all the same.
  assert.match(await m.paste(SHELLS[0], [`--${pat.id.slice(2)}`]).sees(/Go ahead/), /Overlook/);
  for (const shell of SHELLS) {
    const r = spawnSync(which('setsid'), [shell, '-s', '--', pat.id], { input: SCRIPT, env: m.env, encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /run it at a terminal/);
  }
  assert.deepEqual(m.files(), []);
});

test('cut short anywhere, it runs nothing', opts, () => {
  const m = machine();
  const last = SCRIPT.lastIndexOf('overlook_connect "$@"');
  const at = [...Array.from({ length: 40 }, (_, i) => Math.floor((SCRIPT.length * i) / 40)), ...Array.from({ length: SCRIPT.length - last - 1 }, (_, i) => last + i)];
  for (const shell of SHELLS) {
    for (const i of at) {
      const r = spawnSync(shell, ['-s', '--', pat.id], { input: SCRIPT.slice(0, i), env: m.env, encoding: 'utf8' });
      assert.equal(r.stdout, '', `${shell}, ${i} of ${SCRIPT.length}`);
    }
  }
  assert.equal(m.ran(), '');
  assert.deepEqual(m.files(), []);
});

test('failing half way, it says what is there and the way back, and the same line goes on from it', opts, async () => {
  // GitHub out of reach: nothing is left.
  const off = machine();
  fs.writeFileSync(path.join(off.home, '.gitconfig'), `[url "file://${root}/none"]\n\tinsteadOf = ${FROM}\n`);
  const a = off.paste();
  await a.sees(/Go ahead/);
  a.type('y');
  assert.match(await a.sees(/ended 1/), /could not be fetched\.\n\s+Nothing was left on this machine/);
  assert.deepEqual(off.files(), []);

  // No service comes of it.
  const m = machine();
  const systemctl = path.join(m.bin, 'systemctl'), good = fs.readFileSync(systemctl, 'utf8');
  fs.writeFileSync(systemctl, good.replace('*restart*)', '*restart*) echo "no such luck" >&2; exit 1;;\n *never*)'));
  const b = m.paste();
  await b.sees(/Go ahead/);
  b.type('y');
  const text = await b.sees(/ended 1/);
  assert.match(text, /no such luck/);
  assert.match(text, /Its service could not be started/);
  assert.match(text, /What is here now: ~\/claude-tracker, its command in ~\/\.local\/bin, and its service/);
  const undo = text.split('To undo it instead:')[1].split('\n').map((l) => l.trim()).filter((l) => /^(node|rm)/.test(l));
  assert.equal(undo.length, 3);

  fs.writeFileSync(systemctl, good);
  O.request = null;
  const c = m.paste();
  assert.match(await c.sees(/Go ahead/), /go on with the claude-tracker an earlier try left/);
  c.type('y');
  assert.match(await connected(c), /Connected to Acme/);
  assert.equal(m.ran().match(/git clone/g).length, 1, 'not fetched twice');
  Object.assign(O, { token: null, now: {} });

  // The way back takes it all away.
  spawnSync(which('sh'), ['-c', undo.join('\n')], { env: m.env });
  await sleep(1000);
  assert.deepEqual(m.files().filter((f) => /tracker/.test(f) && !/node_modules/.test(f)), []);

  // Stopped with Ctrl-C while it fetches.
  for (const shell of SHELLS) {
    const s = machine();
    fs.writeFileSync(path.join(s.bin, 'git'), `#!/bin/sh\ncase "$1" in clone) mkdir -p "$5"; sleep 30 ;; esac\n`, { mode: 0o755 });
    const d = s.paste(shell);
    await d.sees(/Go ahead/);
    d.type('y');
    await d.sees(/Getting/);
    await sleep(500);
    d.key('C-c');
    assert.match(await d.sees(/ended 1/), /It was stopped\.\n\s+Nothing was left on this machine/);
    assert.deepEqual(s.files(), []);
  }
});

test('with the tracker there already, by whatever way, it goes straight to link', opts, async () => {
  const code = path.join(root, 'elsewhere');
  execFileSync('git', ['clone', '-q', source, code]);
  const unit = (m, text) => { const f = path.join(m.home, '.config', 'systemd', 'user', 'claude-tracker.service'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
  const byCommand = machine(), byService = machine();
  fs.symlinkSync(path.join(code, 'bin', 'cli.js'), path.join(byCommand.bin, 'claude-tracker'));
  unit(byService, `[Service]\nExecStart="/usr/bin/node" "${code}/bin/cli.js" "serve" "--no-tui" "--port" "4999"\n`);
  for (const m of [byCommand, byService]) {
    O.request = null;
    const was = m.files(), t = m.paste();
    const text = await t.sees(/BKTR-WQZM/);
    assert.match(text, /Nothing is installed or changed/);
    O.request.refused = true;
    await t.sees(/ended 1/);
    assert.deepEqual(m.files(), was);
    assert.doesNotMatch(m.ran(), /git |systemctl/);
  }
  // From before it could link: how to update it, and no more.
  fs.rmSync(path.join(code, 'src', 'link-client.js'));
  assert.match((await byCommand.paste().sees(/ended 1/)).replace(/\n/g, ' '), /from before it could connect.*git -C .*elsewhere pull/);
  // Another program of that name, or something in the way, is not touched.
  const other = machine();
  fs.writeFileSync(path.join(other.bin, 'claude-tracker'), '#!/bin/sh\necho "other ran"\n', { mode: 0o755 });
  const said = await other.paste().sees(/ended 1/);
  assert.match(said, /another program called claude-tracker/);
  assert.doesNotMatch(said, /other ran/);
  const way = machine();
  fs.mkdirSync(path.join(way.home, 'claude-tracker'));
  assert.match(await way.paste().sees(/ended 1/), /~\/claude-tracker is there already and is not this/);
  assert.deepEqual(way.files(), ['claude-tracker']);
});

test('once releases are signed, the newest signed one is installed, and nothing unsigned', opts, async () => {
  // What the script was made with is what this version takes.
  const { keys } = JSON.parse(fs.readFileSync(path.join(REPO, 'release-keys.json'), 'utf8'));
  assert.equal(/^ {2}KEYS='(.*)'$/m.exec(SCRIPT)[1], keys.join(' '));

  const key = crypto.generateKeyPairSync('ed25519').privateKey, other = crypto.generateKeyPairSync('ed25519').privateKey;
  const tag = (k, x, c, by = key) => git('tag', '-a', '--cleanup=verbatim', '-m', sign(k, c, by), `release/${x}`, c);
  const was = git('rev-parse', 'HEAD');
  const one = commit(() => fs.writeFileSync(path.join(source, 'release-keys.json'), JSON.stringify({ origins: [], keys: [publicHalf(key)] })));
  const two = commit(), three = commit();
  const at = async (script = SCRIPT) => {
    served = script;
    const m = machine(), t = m.paste();
    await t.sees(/Go ahead/);
    t.type('y');
    const text = await t.sees(/BKTR-WQZM|ended \d/);
    O.request = { ...O.request, refused: true };
    m.stop();
    return { text, m, head: fs.existsSync(path.join(m.home, 'claude-tracker')) ? execFileSync('git', ['-C', path.join(m.home, 'claude-tracker'), 'rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim().split('\n') : null };
  };
  try {
    tag(1, 9, three);              // one number under another's name
    tag(3, 3, three, other);       // another's signature
    const none = await at();
    assert.match(none.text, /no release signed by its owner/);
    assert.deepEqual(none.m.files(), []);
    tag(1, 1, one);
    tag(2, 2, two);
    assert.deepEqual((await at()).head, [two, 'main']);
    // A key the script was made with is asked for, whatever main says its keys are.
    commit(() => fs.writeFileSync(path.join(source, 'release-keys.json'), JSON.stringify({ origins: [], keys: [] })));
    assert.deepEqual((await at(SCRIPT.replace("KEYS=''", `KEYS='${publicHalf(key)}'`))).head, [two, 'main']);
    assert.match((await at(SCRIPT.replace("KEYS=''", `KEYS='${publicHalf(crypto.generateKeyPairSync('ed25519').privateKey)}'`))).text, /no release signed/);
  } finally { served = SCRIPT; git('reset', '-q', '--hard', was); }
});

test('nothing of the machine\'s own was installed, started or changed', { skip }, () => assert.equal(real(), before));
