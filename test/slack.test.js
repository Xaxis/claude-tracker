import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.CLAUDE_TRACKER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-slack-unit-'));
test.after(() => fs.rmSync(process.env.CLAUDE_TRACKER_DIR, { recursive: true, force: true }));
const { toMrkdwn, split, fromSlack, escape, readMessage, download, call } = await import('../src/slack.js');
const { parseKeys, resolveDir } = await import('../src/panes.js');
const { screenOptions, screenDialog, inputBox, readEntry, toolSummary, onePerSession } = await import('../src/providers/claude.js');
const { toolsLine, parseControl } = await import('../src/bridge.js');

/* Screens as Claude Code 2.1.312 drew them, captured from a real session. */
const RULE = '─'.repeat(60);
const PERMISSION = `❯ Use the Bash tool to run: date > stamp.txt
● Writing current date into stamp.txt
  ⎿  $ date > stamp.txt
${RULE}
 Bash command
 Write current date into stamp.txt
${'╌'.repeat(60)}
 date > stamp.txt
${'╌'.repeat(60)}
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and always allow access to /tmp/probe from this project
   3. Yes, and switch to auto mode · auto mode handles these prompts for you
   4. No
 Esc to cancel · Tab to amend`;
const TRUST = `${RULE}
 Accessing workspace:
 /tmp/probe
 Quick safety check: Is this a project you created or one you trust?
 Claude Code'll be able to read, edit, and execute files here.
 Security guide
 ❯ No, exit
   Yes, I trust this folder
 Enter to confirm · Esc to cancel`;
const PICKER = `${'▔'.repeat(60)}
   Select model
     1.  Default (recommended)  Opus 5.5 · Best for everyday, complex tasks
     2.  Opus 5.5               For complex work and everyday tasks
     3.  Fable 5.1              For your toughest challenges
     4.  Sonnet 5.5             Most efficient for simpler tasks
   ❯ 5.  Haiku 5.5 ✔            Fastest for quick answers
     6.  Haiku 4.5              Fastest for quick answers
     7.  Sonnet 5               Efficient for routine tasks
     8.  Opus 5                 Best for everyday, complex tasks
     9.  Fable 5                Most capable for your hardest and longest-running tasks
   ↓ 10. Opus 4.8               Best for everyday, complex tasks
   Enter to set as default · s to use this session only · Esc to cancel`;

test('a permission prompt offers its numbered choices, picked by number', () => {
  const o = screenOptions(PERMISSION);
  assert.deepEqual(o.map((x) => x.keys), [['1'], ['2'], ['3'], ['4']]);
  assert.equal(o[0].label, 'Yes');
  assert.equal(o[3].label, 'No');
});

test('the conversation above the dialog is not read as choices', () => {
  // The `❯` before the earlier prompt is above the rule, so it is not a menu.
  assert.deepEqual(screenOptions(PERMISSION).filter((x) => /Bash tool/.test(x.label)), []);
});

test('a cursor menu is picked by moving to the choice and pressing Enter', () => {
  const o = screenOptions(TRUST);
  assert.deepEqual(o, [
    { label: 'No, exit', keys: ['Enter'] },
    { label: 'Yes, I trust this folder', keys: ['Down', 'Enter'] },
  ]);
});

test('past nine, a numbered choice is reached with the arrows from where the cursor is', () => {
  const o = screenOptions(PICKER);
  assert.equal(o.length, 10);
  assert.deepEqual(o[4].keys, ['5']);
  assert.deepEqual(o[9].keys, ['Down', 'Down', 'Down', 'Down', 'Down', 'Enter']);
  assert.match(o[0].label, /^Default \(recommended\) · Opus 5\.5/);
});

test('a dialog reads as its question: title, what it is about, the command as code, no choices or hints', () => {
  const tip = PERMISSION.replace(' Bash command\n', ' Bash command\n Tip: auto mode handles these prompts for you\n');
  assert.deepEqual(screenDialog(tip), {
    title: 'Bash command',
    body: [
      { text: 'Write current date into stamp.txt', code: false },
      { text: 'date > stamp.txt', code: true },
      { text: 'Do you want to proceed?', code: false },
    ],
  });
  assert.deepEqual(screenDialog(TRUST).body.map((l) => l.text), ['/tmp/probe', 'Quick safety check: Is this a project you created or one you trust?', 'Claude Code\'ll be able to read, edit, and execute files here.', 'Security guide']);
  assert.deepEqual(screenDialog(PICKER), { title: 'Select model', body: [] });
});

test('a screen with nothing to choose offers nothing', () => {
  assert.deepEqual(screenOptions(`${RULE}\n❯ \n${RULE}\n  flubtronic`), []);
});

test('the input box: typed text, several lines, and the dim placeholder that is not text', () => {
  const esc = '\x1b[39m';
  assert.deepEqual(inputBox(`hi\n${RULE}\n${esc}❯ \x1b[2mTry "create a util"\n${RULE}\n  status`), { text: '' });
  assert.deepEqual(inputBox(`${RULE}\n${esc}❯ draft A\n  draft B\n${RULE}\n  status`), { text: 'draft A\ndraft B' });
  assert.deepEqual(inputBox(`${RULE}\n${esc}❯ \n${RULE}`), { text: '' });
  // A past prompt in the conversation has no rule straight under it.
  assert.equal(inputBox(`\x1b[48;5;237m❯ old prompt\nreply\n`), null);
});

test('keys: names, control keys, and never Ctrl-C', () => {
  assert.deepEqual(parseKeys(['esc', '2', 'down', 'Enter', 'shift-tab', 'ctrl-o']), ['Escape', '2', 'Down', 'Enter', 'BTab', 'C-o']);
  assert.throws(() => parseKeys(['ctrl-c']), /Ctrl-C twice closes Claude Code/);
  assert.throws(() => parseKeys(['C-c']), /Ctrl-C/);
  assert.throws(() => parseKeys(['^m']), /not a key Claude Code uses/);
  assert.throws(() => parseKeys(['rm -rf']), /not a key/);
});

test('transcripts: only what a person typed counts as a prompt', () => {
  const st = { tools: [] };
  const human = { type: 'user', origin: { kind: 'human' }, promptSource: 'typed', message: { content: 'fix the bug' }, timestamp: '2026-10-28T10:00:00Z' };
  assert.deepEqual(readEntry(human, st).map((i) => [i.kind, i.text]), [['prompt', 'fix the bug']]);
  const peer = { type: 'user', origin: { kind: 'peer' }, promptSource: 'system', isMeta: true, message: { content: 'Another Claude session sent a message: hi' } };
  assert.deepEqual(readEntry(peer, st), []);
  // A teammate message carries no origin at all, in a transcript that has them elsewhere.
  const teammate = { type: 'user', message: { content: 'Another Claude session sent a message:\n<teammate-message>…' } };
  assert.deepEqual(readEntry(teammate, st), []);
  assert.deepEqual(readEntry(teammate, { tools: [] }), [], 'worded as injected, even before any origin is seen');
  const task = { type: 'user', origin: { kind: 'task-notification' }, message: { content: '<task-notification>…' } };
  assert.deepEqual(readEntry(task, st), []);
  const result = { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } };
  assert.deepEqual(readEntry(result, st), []);
});

test('transcripts: a message the person sent mid-turn is read as such; an agent\'s hand-back is not', () => {
  // As Claude Code 2.1.329 writes them.
  const mid = { type: 'attachment', attachment: { type: 'queued_command', prompt: 'also check the footer', commandMode: 'prompt', origin: { kind: 'human' } }, timestamp: '2026-11-20T12:53:47.363Z' };
  assert.deepEqual(readEntry(mid, { tools: [] }).map((i) => [i.kind, i.text]), [['midturn', 'also check the footer']]);
  const task = { type: 'attachment', attachment: { type: 'queued_command', prompt: '<task-notification>…', commandMode: 'task-notification' } };
  assert.deepEqual(readEntry(task, { tools: [] }), []);
  const agent = { type: 'attachment', attachment: { type: 'queued_command', prompt: '<agent-message from="a1">…', commandMode: 'prompt' } };
  assert.deepEqual(readEntry(agent, { tools: [] }), []);
});

test('transcripts: commands, interruptions and command output read as such', () => {
  const st = { tools: [] };
  const cmd = { type: 'user', origin: { kind: 'human' }, message: { content: '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>' } };
  assert.deepEqual(readEntry(cmd, st).map((i) => [i.kind, i.text, i.command]), [['prompt', '/model opus', true]]);
  const out = { type: 'user', message: { content: '<local-command-stdout>Set model to \x1b[1mOpus\x1b[22m</local-command-stdout>' } };
  assert.deepEqual(readEntry(out, st).map((i) => [i.kind, i.text]), [['note', 'Set model to Opus']]);
  const stop = { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } };
  assert.deepEqual(readEntry(stop, st).map((i) => [i.kind, i.text]), [['note', 'interrupted']]);
});

test('transcripts: tool calls ride along with the next thing Claude writes', () => {
  const st = { tools: [] };
  const a = (content) => ({ type: 'assistant', cwd: '/w/app', message: { content } });
  assert.deepEqual(readEntry(a([{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }]), st), []);
  assert.deepEqual(readEntry(a([{ type: 'tool_use', name: 'Edit', input: { file_path: '/w/app/src/x.js' } }]), st), []);
  assert.deepEqual(readEntry(a([{ type: 'thinking', thinking: '…' }]), st), []);
  const [t] = readEntry(a([{ type: 'text', text: 'Tests pass.' }]), st);
  assert.equal(t.text, 'Tests pass.');
  assert.deepEqual(t.tools.map((x) => [x.verb, x.what]), [['ran', 'npm test'], ['edited', 'src/x.js']]);
  assert.equal(st.turnTools, 2);
  assert.deepEqual(st.tools, [], 'carried once');
  assert.deepEqual(readEntry({ ...a([{ type: 'text', text: 'sub' }]), isSidechain: true }, st), [], 'subagents are not the conversation');
  readEntry({ type: 'user', origin: { kind: 'human' }, message: { content: 'next' } }, st);
  assert.deepEqual([st.turnTools, st.lastTool], [0, null], 'a new turn starts with nothing done');
});

test('transcripts: a title the person gave outranks the generated one', () => {
  const st = { tools: [] };
  readEntry({ type: 'ai-title', aiTitle: 'Generated' }, st);
  assert.equal(st.title, 'Generated');
  readEntry({ type: 'custom-title', customTitle: 'Mine' }, st);
  readEntry({ type: 'ai-title', aiTitle: 'Newer generated' }, st);
  assert.equal(st.title, 'Mine');
});

test('a session suspended with ^Z and continued in a new process is listed once, as the process in use', () => {
  const e = (pid, sessionId, startedAt, updatedAt) => [pid, { s: { pid, sessionId, startedAt, updatedAt } }];
  const byPid = new Map([
    e(3851546, 'ravn', Date.parse('2026-12-06T15:38Z'), Date.parse('2026-12-13T02:44Z')),   // suspended
    e(3750663, 'ravn', Date.parse('2026-12-13T15:14Z'), Date.parse('2026-12-14T16:47Z')),   // --continue
    e(42, 'other', 1, 2),
  ]);
  const one = onePerSession(byPid);
  assert.deepEqual([...one.keys()].sort((a, b) => a - b), [42, 3750663]);
  assert.equal(one.get(3750663), byPid.get(3750663));
  // Brought back with fg and used again, the old process is the one shown.
  byPid.get(3851546).s.updatedAt = Date.parse('2026-12-14T18:00Z');
  assert.deepEqual([...onePerSession(byPid).keys()].sort((a, b) => a - b), [42, 3851546]);
});

test('a turn\'s tools as one line', () => {
  const tools = [
    toolSummary({ name: 'Bash', input: { command: 'npm ci' } }),
    toolSummary({ name: 'Bash', input: { command: 'npm test' } }),
    toolSummary({ name: 'Bash', input: { command: 'git status' } }),
    toolSummary({ name: 'Read', input: { file_path: '/a/b.js' } }),
    toolSummary({ name: 'Read', input: { file_path: '/a/c.js' } }),
    toolSummary({ name: 'Edit', input: { file_path: '/a/b.js' } }),
    toolSummary({ name: 'mcp__linear__get_issue', input: {} }),
  ].filter(Boolean);
  assert.equal(toolsLine(tools), ':hammer_and_wrench: ran 3 commands, the last `git status` · read 2 files · edited `/a/b.js` · used get_issue (linear)');
  assert.equal(toolsLine(tools.slice(0, 2)), ':hammer_and_wrench: ran `npm ci`, `npm test`');
  assert.equal(toolSummary({ name: 'TodoWrite', input: {} }), null);
  assert.equal(toolsLine([]), '');
});

test('`;` commands, since Slack keeps `/` for its own', () => {
  assert.deepEqual(parseControl(';compact'), ['compact', '']);
  assert.deepEqual(parseControl('; model  opus'), ['model', 'opus']);
  assert.deepEqual(parseControl(';keys down enter'), ['keys', 'down enter']);
  assert.equal(parseControl('no; not this'), null);
  assert.equal(parseControl(';;'), null);
});

test('Markdown to Slack: emphasis, links, headings, lists, code and tables', () => {
  const out = toMrkdwn('# Done\n\nFixed **two** bugs in `a<b>.js` and *one* typo. [PR](https://x.co/a?b=1&c=2)\n\n- one\n  - two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```js\nif (a < b && c) {}\n```\n~~old~~ snake_case_name 2*3*4');
  assert.equal(out, [
    '*Done*', '',
    'Fixed *two* bugs in `a&lt;b&gt;.js` and _one_ typo. <https://x.co/a?b=1&amp;c=2|PR>', '',
    '• one', '  • two', '',
    '```', '| a | b |', '| 1 | 2 |', '```', '',
    '```', 'if (a &lt; b &amp;&amp; c) {}', '```',
    '~old~ snake_case_name 2*3*4',
  ].join('\n'));
});

test('long text splits on breaks, and a code block cut in two stays code', () => {
  const parts = split(`${'a'.repeat(3000)}\n\n\`\`\`\n${'b\n'.repeat(400)}\`\`\`\nend`, 3500);
  assert.ok(parts.every((p) => p.length <= 3510));
  for (const p of parts) assert.equal((p.match(/^```/gm) ?? []).length % 2, 0, 'fences balanced in every part');
  assert.equal(parts.join('').replace(/```\n/g, '').replace(/\n```/g, '').replace(/\s/g, '').length,
    `${'a'.repeat(3000)}${'b'.repeat(400)}end`.length);
});

test('what was typed in Slack comes back as typed', () => {
  assert.equal(fromSlack('see <https://x.co/a?b=1&amp;c=2|x.co/a?b=1&amp;c=2> &lt;div&gt; 5 &gt; 3'), 'see https://x.co/a?b=1&c=2 <div> 5 > 3');
  assert.equal(fromSlack('<mailto:a@b.co|a@b.co> in <#C1|general> for <@U1> <!here>'), 'a@b.co in #general for @U1 @here');
  assert.equal(fromSlack('<https://plain.example>'), 'https://plain.example');
  // A folder name Slack made a link of is the folder name, not a web address.
  assert.equal(fromSlack('new <http://overlook.technology|overlook.technology>'), 'new overlook.technology');
  assert.equal(escape('<&>'), '&lt;&amp;&gt;');
});

// What the Claude connector posts for the owner, as Slack keeps it (2026-11-26).
const footer = { type: 'context', block_id: 'mcp_attribution_footer', elements: [{ type: 'mrkdwn', text: '*Sent using* Claude', verbatim: false }] };
const rich = (...elements) => ({ type: 'rich_text', block_id: 'b1', elements: [{ type: 'rich_text_section', elements }] });

test('a message sent through an app reads as written: no footer, and the app named', () => {
  assert.deepEqual(readMessage({ text: ';keys 1 *Sent using* Claude', blocks: [rich({ type: 'text', text: ';keys 1' }), footer] }), { text: ';keys 1', via: 'Claude' });
  assert.deepEqual(readMessage({ text: 'new `/mnt/x` *Sent using* Claude', blocks: [rich({ type: 'text', text: 'new ' }, { type: 'text', text: '/mnt/x', style: { code: true } }), footer] }),
    { text: 'new `/mnt/x`', via: 'Claude' });
  // With no blocks, the footer still comes off the text.
  assert.deepEqual(readMessage({ text: 'help *Sent using* Claude' }), { text: 'help', via: 'Claude' });
  assert.deepEqual(readMessage({ text: 'plain &amp; simple' }), { text: 'plain & simple', via: null });
});

test('rich text: links as typed or as meant, people, emoji, lists, quotes and code blocks', () => {
  const ev = { blocks: [{ type: 'rich_text', elements: [
    { type: 'rich_text_section', elements: [
      { type: 'text', text: 'see ' }, { type: 'link', url: 'http://overlook.technology', text: 'overlook.technology' },
      { type: 'text', text: ' and ' }, { type: 'link', url: 'https://x.co/a?b=1', text: 'the docs' },
      { type: 'text', text: ' for ' }, { type: 'user', user_id: 'U1' }, { type: 'text', text: ' ' }, { type: 'emoji', name: 'tada', unicode: '1f389' },
      { type: 'text', text: '\n' },
    ] },
    { type: 'rich_text_list', style: 'bullet', indent: 0, elements: [
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'one' }] },
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'two' }] },
    ] },
    { type: 'rich_text_quote', elements: [{ type: 'text', text: 'quoted' }] },
    { type: 'rich_text_preformatted', elements: [{ type: 'text', text: 'a < b\nc' }] },
  ] }] };
  assert.equal(readMessage(ev).text, 'see overlook.technology and https://x.co/a?b=1 for @U1 🎉\n- one\n- two\n> quoted\n```\na < b\nc\n```');
});

test('a bare folder name is found where projects are kept; a path is taken as it is', () => {
  const base = fs.mkdtempSync(path.join(os.homedir(), '.ct-resolve-'));
  try {
    fs.mkdirSync(path.join(base, 'a', 'site.example'), { recursive: true });
    fs.mkdirSync(path.join(base, 'a', 'here'), { recursive: true });
    fs.mkdirSync(path.join(base, 'b', 'both'), { recursive: true });
    fs.mkdirSync(path.join(base, 'a', 'both'), { recursive: true });
    const work = [path.join(base, 'a', 'here'), path.join(base, 'b', 'x')];
    assert.equal(resolveDir('site.example', work), path.join(base, 'a', 'site.example'));
    assert.equal(resolveDir(path.join(base, 'a', 'here'), []), path.join(base, 'a', 'here'));
    assert.throws(() => resolveDir('both', work), /in more than one place/);
    assert.throws(() => resolveDir('no-such-folder-here', work), /no folder called no-such-folder-here/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('the bot token goes to Slack\'s file host and nowhere else, not even where that sends it on', async () => {
  const asked = [];
  const server = http.createServer((req, res) => {
    asked.push([req.url, req.headers.authorization]);
    if (req.url === '/moved') res.writeHead(302, { location: '/file' }).end(); else res.end('it');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const here = `http://127.0.0.1:${server.address().port}`;
  const real = globalThis.fetch, sent = [];
  try {
    for (const url of [`${here}/file`, 'https://files.slack.com.evil.example/x', 'http://files.slack.com/x', 'https://files.slack.com:8443/x', 'https://files.slack.com@evil.example/x', 'https://evil.example/files.slack.com', 'nonsense', undefined]) {
      await assert.rejects(download('xoxb-1', url), /not a file on Slack/, String(url));
    }
    assert.deepEqual(asked, []);
    globalThis.fetch = async (url, o) => { sent.push([String(url), o.headers.authorization, o.redirect]); return new Response('real'); };
    assert.equal(String(await download('xoxb-1', 'https://files.slack.com/files-pri/T1-F1/a.txt')), 'real');
    assert.deepEqual(sent, [['https://files.slack.com/files-pri/T1-F1/a.txt', 'Bearer xoxb-1', 'manual']]);
    globalThis.fetch = real;
    process.env.CLAUDE_TRACKER_TEST_SLACK_FILES = here;
    assert.equal(String(await download('xoxb-1', `${here}/file`)), 'it');
    await assert.rejects(download('xoxb-1', `${here}/moved`), /302/);
    assert.deepEqual(asked.map(([u]) => u), ['/file', '/moved'], 'it is not followed');
  } finally { globalThis.fetch = real; delete process.env.CLAUDE_TRACKER_TEST_SLACK_FILES; server.close(); }
});

test('only a web or mail link becomes one: no text of a session\'s calls anyone', async () => {
  for (const u of ['!channel', '!here', '@U123', '#C1', '!subteam^S1', 'javascript:alert(1)', 'file:///etc/passwd', '!channel|x', './a.md']) {
    assert.equal(toMrkdwn(`see [x](${u})`), `see [x](${u})`);
  }
  assert.equal(toMrkdwn('[a](HTTPS://a.example/) [b](http://b.example) [c](mailto:c@c.example)'), '<HTTPS://a.example/|a> <http://b.example|b> <mailto:c@c.example|c>');
  assert.equal(toMrkdwn('[<!channel>](https://a.example) <!channel>'), '<https://a.example|&lt;!channel&gt;> &lt;!channel&gt;');
  // The words of a notification, kept beside the blocks: a session's name, or what a command printed.
  const real = globalThis.fetch;
  let said;
  try {
    globalThis.fetch = async (url, o) => { said = o.body.get('text'); return Response.json({ ok: true }); };
    await call('xoxb-1', 'chat.postMessage', { text: '<@U1> <!channel>: idle <!date^1^{time}|x>', blocks: [] });
  } finally { globalThis.fetch = real; }
  assert.equal(said, '<@U1> &lt;!channel>: idle <!date^1^{time}|x>');
});
