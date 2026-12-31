#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/*
 * A made-up terminal agent, Pal, with ways of its own on every point where
 * agents differ: where it says it is running and in what words, how its
 * transcript is written, what its input box and its questions look like, which
 * keys answer, stop and empty them, and how it is told to quit. Its provider is
 * pal-provider.js.
 *
 *   ask …   asks before it answers: a allows, d denies, Ctrl-G leaves it
 *   slow …  works for 30s (Ctrl-G stops it)
 *   limit … stops, its account used up
 *   :quit   quits
 *
 * With a .pal-dies file in its folder it ends before it is ready.
 *
 * Esc does nothing in it, and Ctrl-C quits at once, so a test can tell if either
 * was sent in place of its own key.
 */
const home = process.env.PAL_HOME;
const id = `pal-${crypto.randomBytes(6).toString('hex')}`;
const model = process.argv[process.argv.indexOf('-m') + 1 || Infinity] ?? 'small';
const care = process.argv[process.argv.indexOf('--care') + 1 || Infinity];
const running = path.join(home, 'running', `${id}.txt`);
const talk = path.join(home, 'talks', `${id}.ndjson`);
for (const f of [running, talk]) fs.mkdirSync(path.dirname(f), { recursive: true });

if (fs.existsSync('.pal-dies')) { console.log('Pal: no licence'); process.exit(1); }

let state = 'ready', input = '', timer = null, shown = [];
const record = (who, what, extra = {}) => fs.appendFileSync(talk, `${JSON.stringify({ t: Math.floor(Date.now() / 1000), who, what, ...extra })}\n`);
function now(s) {
  state = s;
  fs.writeFileSync(`${running}.new`, [id, process.pid, s, Date.now(), process.env.TMUX_PANE ?? '', process.cwd()].join('\n'));
  fs.renameSync(`${running}.new`, running);
  draw();
}
function draw() {
  const foot = state === 'asking' ? 'PAL ASKS: run "make"?\r\n[a] allow it  [d] deny it\r\n' : `| ${input.split('\n').join('\r\n| ')}\r\n(${model}${care ? `, ${care} care` : ''}, ${state})\r\n`;
  process.stdout.write(`\x1b[2J\x1b[H${shown.slice(-8).map((l) => `${l}\r\n`).join('')}${foot}`);
}
const quit = (code) => { fs.rmSync(running, { force: true }); process.exit(code); };
const answer = (text) => { record('pal', text); shown.push(`pal: ${text}`); now('ready'); };

function submit(text) {
  if (text === ':quit') quit(0);
  record('me', text);
  shown.push(`me: ${text.split('\n')[0]}`);
  now('thinking');
  timer = setTimeout(() => {
    record('tool', 'make');
    if (text.startsWith('limit')) { record('out', 'no more today'); now('ready'); }
    else if (text.startsWith('ask')) now('asking');
    else answer(`you said ${text}`);
  }, text.startsWith('slow') ? 30_000 : 300);
}

process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  for (const c of d.replace(/\x1b\[20[01]~/g, '')) {
    if (c === '\x03') quit(130);
    else if (state === 'asking') { if (c === 'a') answer('allowed'); else if (c === 'd') answer('denied'); else if (c === '\x07') { record('stopped', ''); now('ready'); } }
    else if (c === '\x07') { if (state === 'thinking') { clearTimeout(timer); record('stopped', ''); now('ready'); } }
    else if (c === '\x17') input = '';
    else if (c === '\r') { const t = input; input = ''; if (t.trim()) submit(t); }
    else if (c === '\n' || c >= ' ') input += c;
  }
  draw();
});
process.on('SIGTERM', () => quit(0));
process.stdout.write('\x1b[?2004h');
now('ready');
