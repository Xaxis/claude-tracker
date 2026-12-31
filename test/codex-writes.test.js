import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/*
 * When a Codex started here may write: only with claude-core's guard, Codex's
 * own sandbox, its MCP servers and its saved rules all seen to be as they must.
 * Here each is a stand-in that can be made to say anything; what the real
 * Codex does once it may is in codex-e2e.test.js.
 */
const root = fs.realpathSync(fs.mkdtempSync(path.join(fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir(), 'ct-writes-')));
const home = path.join(root, 'home'), core = path.join(home, '.claude', 'claude-core'), data = path.join(root, 'data'), dir = path.join(root, 'work'), ch = path.join(home, '.codex');
for (const d of [path.join(core, 'bin'), path.join(core, 'hooks'), data, ch, path.join(dir, '.git'), path.join(root, 'bin')]) fs.mkdirSync(d, { recursive: true });
process.on('exit', () => { for (const d of [home, data, path.join(dir, '.git')]) fs.chmodSync(d, 0o755); for (const d of ['bin', 'hooks']) try { fs.chmodSync(path.join(core, d), 0o755); } catch { /* gone */ } fs.rmSync(root, { recursive: true, force: true }); });
Object.assign(process.env, { HOME: home, CLAUDE_TRACKER_DIR: data, PATH: `${path.join(root, 'bin')}:/usr/bin:/bin` });
delete process.env.CODEX_HOME;
const codexBin = path.join(root, 'bin', 'codex'), guardBin = path.join(core, 'bin', 'codex-guard');
/** A program that notes what it was asked, then does `body`. */
const program = (file, body) => fs.writeFileSync(file, `#!/bin/sh\nfor a do printf '%s\\n' "$a"; done > '${root}/asked-${path.basename(file)}'-"$1"\n${body}\n`, { mode: 0o755 });
const asked = (what) => fs.readFileSync(path.join(root, `asked-${what}`), 'utf8').trimEnd().split('\n');
const GUARD = { guarded: true, why: [], home: ch, cwd: dir };
const guard = (said, code = 0) => program(guardBin, `cat <<'EOF'\n${typeof said === 'string' ? said : JSON.stringify(said)}\nEOF\nexit ${code}`);
const codex = ({ sandbox = 'echo held', mcp = 'echo "[]"' } = {}) => program(codexBin, `case "$1" in sandbox) ${sandbox} ;; mcp) ${mcp} ;; *) exit 9 ;; esac`);

const { DRIVEN, whyReadOnly } = await import('../src/providers/index.js');
const { session } = DRIVEN.find((p) => p.id === 'codex');
const why = (ask = { dir }) => whyReadOnly({ session }, ask);
test.beforeEach(() => { guard(GUARD); codex(); });

test('it may write when all of it holds, and is started with just what was looked at', async () => {
  assert.equal(await why({ dir, model: 'gpt-a', effort: 'high' }), null);
  const line = session.start({ dir, model: 'gpt-a', effort: 'high', writes: true, asks: true });
  assert.match(line, / --no-daemon -s workspace-write -a on-request -m gpt-a -c /);
  assert.ok(line.startsWith(`CODEX_HOME=${ch} TMPDIR="$(mktemp -d /var/tmp/codex.XXXXXX)" ${codexBin} `), line);
  // As the shell in its pane reads it: the flags the guard was asked about, and the sandbox, and the servers.
  const flags = line.slice(line.indexOf(' -m gpt-a ') + 10).match(/'[^']*'|\S+/g).map((x) => x.replace(/^'|'$/g, ''));
  const g = asked('codex-guard-check');
  assert.deepEqual(g, ['check', '--home', ch, '--cwd', dir, '--json', '--', ...flags]);
  const s = asked('codex-sandbox');
  assert.deepEqual(s.slice(1, flags.length + 2), [...flags, '--']);
  assert.deepEqual(asked('codex-mcp'), ['mcp', 'list', '--json', ...flags]);
  for (const f of ['sandbox_workspace_write.writable_roots=[]', 'sandbox_workspace_write.network_access=false', 'sandbox_workspace_write.exclude_slash_tmp=true', 'approvals_reviewer="user"']) assert.ok(flags.includes(f), f);
  assert.match(session.start({ dir, writes: true }), / -a never /, 'with no one there to answer, it does not ask');
  for (const o of [{}, { writes: true }, { writes: true, asks: true }]) assert.doesNotMatch(session.start({ dir, ...o }), /danger|bypass|yolo|auto_review|approve-for-me/);
});

test('not told it may write, it only reads, as before', () => {
  assert.equal(session.start({ dir, model: 'gpt-a' }), 'codex --no-daemon -s read-only -a never -m gpt-a -c check_for_update_on_startup=false');
  assert.throws(() => session.start({ dir, writes: true, skipPermissions: true }), /only in its sandbox/);
});

const noes = {
  'no guard': [() => fs.rmSync(guardBin), /codex-guard is not installed/],
  'not guarded': [() => guard({ ...GUARD, guarded: false, why: ['the hook is untrusted', 'prove it first'] }, 1), /not guarded: the hook is untrusted; prove it first/],
  'guarded, it says, and fails': [() => guard(GUARD, 1), /not guarded/],
  'not guarded, it says, and exits 0': [() => guard({ ...GUARD, guarded: false }), /not guarded/],
  'a word for yes that is not true': [() => guard({ ...GUARD, guarded: 'yes' }), /not understood/],
  'an answer that is no JSON': [() => guard('fine'), /not understood/],
  'an answer about another folder': [() => guard({ ...GUARD, cwd: '/' }), /not understood/],
  'an answer about another home': [() => guard({ ...GUARD, home: '/' }), /not understood/],
  'a guard asked wrongly': [() => program(guardBin, 'echo "error: only -c" >&2; exit 2'), /not guarded: error: only -c/],
  'a guard that does not answer': [() => program(guardBin, 'exec sleep 60'), /not guarded: no answer in 20 s/],
  'a sandbox that can not run': [() => codex({ sandbox: 'echo "bwrap: loopback: not permitted" >&2; exit 1' }), /its sandbox can run no command here: bwrap: loopback: not permitted/],
  'a sandbox that fails without a word': [() => codex({ sandbox: 'exit 3' }), /can run no command here: it failed \(3\) and said nothing$/],
  'a sandbox that ran nothing': [() => codex({ sandbox: ':' }), /does not hold there: it said nothing/],
  'an MCP server': [() => codex({ mcp: `echo '[{"name":"files","enabled":true},{"name":"off","enabled":false}]'` }), /MCP server runs outside its sandbox and its guard: files\./],
  'MCP servers it can not list': [() => codex({ mcp: 'echo broken >&2; exit 1' }), /could not be listed: broken/],
  'a list that is none': [() => codex({ mcp: `echo '{"servers":1}'` }), /could not be listed/],
  'no Codex': [() => fs.rmSync(codexBin), /can run no command here: not installed/],
  'settings of the project\'s own': [() => fs.mkdirSync(path.join(dir, '.codex')), /work\/\.codex holds settings of the project's own/],
  'a saved rule that frees a command': [() => { fs.mkdirSync(path.join(ch, 'rules')); fs.writeFileSync(path.join(ch, 'rules', 'default.rules'), 'prefix_rule(pattern=["git"], decision="allow")\n'); }, /default\.rules let commands out/],
};
for (const [name, [make, says]] of Object.entries(noes)) {
  test(`it only reads with ${name}, and says so`, async () => {
    make();
    assert.match(String(await why()), says);
    for (const f of [path.join(ch, 'rules'), path.join(dir, '.codex')]) fs.rmSync(f, { recursive: true, force: true });
  });
}

test('every reason is told at once; and it is asked anew each time', async () => {
  guard({ ...GUARD, guarded: false, why: ['one'] }, 1);
  codex({ sandbox: 'echo two >&2; exit 1' });
  assert.match(await why(), /one\. Also, its sandbox can run no command here: two/);
  guard(GUARD); codex();
  assert.equal(await why(), null);
});

test('its sandbox is seen to hold: its folder is one to write in, and its git, home, guard and the tracker\'s data are not', { skip: process.getuid?.() === 0 && 'root can write anywhere' }, async () => {
  codex({ sandbox: 'while [ "$1" != -- ]; do shift; done; shift; exec "$@"' });   // no sandbox at all: what may be written is as files are marked
  const locked = [home, ch, data, core + '/bin', core + '/hooks', path.join(dir, '.git')];
  const lock = (mode) => { for (const d of locked) fs.chmodSync(d, mode); fs.chmodSync(guardBin, mode); };
  lock(0o555);
  try {
    assert.equal(await why(), null);
    for (const d of locked.filter((x) => !x.endsWith('/bin'))) {
      fs.chmodSync(d, 0o755);
      assert.match(await why(), new RegExp(`does not hold there: it could write to ${d.replaceAll('.', '\\.')}$`));
      fs.chmodSync(d, 0o555);
    }
    fs.chmodSync(dir, 0o555);
    assert.match(await why(), /could not write in its own folder/);
  } finally { fs.chmodSync(dir, 0o755); lock(0o755); }
});

test('asked of no folder, whether it could anywhere here: in an empty one of its own', async () => {
  program(guardBin, `printf '{"guarded":true,"home":"${ch}","cwd":"%s"}' "$5"`);
  assert.equal(await why({}), null);
  assert.ok(!fs.existsSync(asked('codex-guard-check')[4]), 'which is gone after');
});
