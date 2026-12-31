import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-tracker-panes-'));
process.env.CLAUDE_TRACKER_DIR = TMP;
const { capturer, processes, ttyName } = await import('../src/panes.js');
const hasTmux = spawnSync('tmux', ['-V']).status === 0;
const sock = path.join(TMP, 'tmux.sock');
const env0 = { ...process.env };
for (const k of ['TMUX', 'TMUX_PANE']) delete env0[k];
const tmux = (...args) => spawnSync('tmux', ['-S', sock, ...args], { encoding: 'utf8', env: env0 });
process.on('exit', () => { tmux('kill-server'); fs.rmSync(TMP, { recursive: true, force: true }); });

/** A tmux that answers captures from a table, and says what it was asked. */
function fakeTmux(screens) {
  const runs = [];
  const run = async (socket, args) => {
    runs.push({ socket, args });
    let out = '';
    for (let i = 0; i < args.length; i++) {
      if (args[i] === 'capture-pane') {
        const pane = args[args.indexOf('-t', i) + 1];
        if (screens[pane] == null) throw Object.assign(new Error(`can't find pane: ${pane}`), { stdout: out });
        out += `${args[i + 2] === '-e' ? '\x1b[1m' : ''}${screens[pane]}\n`;
      } else if (args[i] === 'display-message') out += `${args[i + 2]}\n`;
    }
    return out;
  };
  return { run, runs };
}

test('screens asked for together are captured by one tmux per server, each its own', async () => {
  const t = fakeTmux({ '%1': 'one', '%2': 'two', '%3': 'three' });
  const capture = capturer({ run: t.run });
  const got = await Promise.all([capture(null, '%1'), capture(null, '%2'), capture(null, '%2'), capture(null, '%3', true), capture('/s2', '%1')]);
  assert.deepEqual(got, ['one\n', 'two\n', 'two\n', '\x1b[1mthree\n', 'one\n']);
  assert.equal(t.runs.length, 2, 'one for each server');
  assert.equal(t.runs.find((r) => r.socket === null).args.filter((a) => a === 'capture-pane').length, 3, 'the same screen asked twice is captured once');
  await capture(null, '%1');
  assert.equal(t.runs.length, 3, 'a later ask is a new capture');
});

test('a pane gone fails alone: the screens before and after it still come', async () => {
  const t = fakeTmux({ '%1': 'one', '%3': 'three', '%12': 'twelve' });
  const capture = capturer({ run: t.run });
  const got = await Promise.allSettled([capture(null, '%1'), capture(null, '%9'), capture(null, '%3'), capture(null, '%12')]);
  assert.deepEqual(got.map((r) => r.value ?? r.reason.message), ['one\n', "can't find pane: %9", 'three\n', 'twelve\n']);
  assert.equal(t.runs.length, 2, 'asked again for the rest, once');
  // A failure that names no pane - the server gone, a timeout - is every one's.
  const down = capturer({ run: async () => { throw Object.assign(new Error('lost server'), { stdout: '' }); } });
  const all = await Promise.allSettled([down(null, '%1'), down(null, '%2')]);
  assert.deepEqual(all.map((r) => r.reason?.message), ['lost server', 'lost server']);
});

test('real tmux: one command line captures each pane as capturing it alone does', { skip: !hasTmux && 'needs tmux' }, async () => {
  for (const [name, text] of [['a', 'alpha here'], ['b', 'beta here']]) {
    tmux('new-session', '-d', '-s', name, '-x', '80', '-y', '10', `printf '\\033[1m%s\\033[0m\\n' '${text}'; sleep 600`);
  }
  const panes = tmux('list-panes', '-a', '-F', '#{pane_id}').stdout.trim().split('\n');
  await new Promise((r) => setTimeout(r, 300));
  const capture = capturer();
  const [a, gone, b, bDrawn] = await Promise.allSettled([capture(sock, panes[0]), capture(sock, '%999'), capture(sock, panes[1]), capture(sock, panes[1], true)]);
  assert.equal(a.value, tmux('capture-pane', '-p', '-t', panes[0]).stdout);
  assert.match(a.value, /alpha here/);
  assert.match(gone.reason.message, /can't find pane: %999/);
  assert.equal(b.value, tmux('capture-pane', '-p', '-t', panes[1]).stdout);
  assert.equal(bDrawn.value, tmux('capture-pane', '-p', '-e', '-t', panes[1]).stdout);
  assert.match(bDrawn.value, /\x1b\[1mbeta here/);
});

test('/proc says what ps says of a process in a tmux pane: its terminal, its group, its command', { skip: (!hasTmux || !fs.existsSync('/proc/self/stat')) && 'needs tmux and /proc' }, async () => {
  tmux('new-session', '-d', '-s', 'p', '-x', '80', '-y', '10', 'sleep 600');
  const [pane, tty, pid] = tmux('list-panes', '-t', 'p', '-F', '#{pane_id}\t#{pane_tty}\t#{pane_pid}').stdout.trim().split('\t');
  assert.ok(pane);
  // Once its shell has handed over to the command.
  for (let i = 0; i < 50 && !/^sleep/.test((await processes([Number(pid)])).get(Number(pid))?.args); i++) await new Promise((r) => setTimeout(r, 100));
  const mine = (await processes([Number(pid), 999999999])).get(Number(pid));
  assert.equal(mine.tty, tty.replace(/^\/dev\//, ''), 'the same terminal tmux names');
  const ps = spawnSync('ps', ['-o', 'pgid=,tpgid=,tty=,args=', '-p', pid], { encoding: 'utf8' }).stdout.trim().split(/\s+/);
  assert.deepEqual([mine.pgid, mine.tpgid, mine.tty, mine.args], [Number(ps[0]), Number(ps[1]), ps[2], ps.slice(3).join(' ')]);
  assert.equal((await processes([999999999])).size, 0, 'a process that is gone is not listed');
  assert.equal(ttyName(0), null);
  assert.equal(ttyName((136 << 8) | 5), 'pts/5');
  assert.equal(ttyName((136 << 8) | (300 & 0xff) | ((300 & ~0xff) << 12)), 'pts/300', 'past 255, as the kernel numbers it');
});

test('a folder\'s name is never run by tmux, which expands formats in where a session starts', { skip: !hasTmux && 'needs tmux' }, async () => {
  const { startPanes } = await import('../src/panes.js');
  const ran = path.join(TMP, 'ran');
  process.env.CLAUDE_TRACKER_LAUNCH = 'true';
  process.env.CT_RAN = ran;
  tmux('new-session', '-d', '-s', 'keep', 'sleep 600');
  tmux('set-environment', '-g', 'CT_RAN', ran);
  const panes = startPanes();
  try {
    for (const name of ['a #(touch $CT_RAN) b', '#{pid}', 'c#', '##(touch $CT_RAN)', '#[fg=red]#(touch $CT_RAN)', '#S ##[x', 'semi;']) {
      const dir = path.join(TMP, 'dirs', name);
      fs.mkdirSync(dir, { recursive: true });
      const r = await panes.act({ op: 'launch', dir, socket: sock });
      const pid = tmux('display-message', '-p', '-t', r.pane, '#{pane_pid}').stdout.trim();
      // Its working folder, from the system: tmux escapes a $ in what it prints.
      const cwd = fs.existsSync(`/proc/${pid}/cwd`) ? fs.readlinkSync(`/proc/${pid}/cwd`)
        : spawnSync('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', pid], { encoding: 'utf8' }).stdout.split('\n').find((l) => l[0] === 'n')?.slice(1);
      assert.equal(cwd, fs.realpathSync(dir), 'it starts in the folder itself');
    }
    tmux('run-shell', 'true');   // whatever tmux was given to run before this has started
    assert.equal(fs.existsSync(ran), false, 'nothing in a name ran');
  } finally { panes.stop(); }
});
