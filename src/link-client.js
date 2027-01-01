import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import tty from 'node:tty';
import { inAgent } from './board-client.js';
import { DATA_DIR, REPO_DIR } from './paths.js';
import { checkServer } from './proof.js';
import { KEY_ID, MAY, checkLink, keyIdOf, letters } from './signed.js';
import { LEVELS, OVERLOOK, call, distrust, forgetLink, keyOf, keys, lastAsked, levelOf, linkOf, newKey, originOf, saveLink, seen, setLevel, shown, trust, whyNot } from './link-store.js';

/**
 * `claude-tracker link`: connecting this machine to Overlook, and deciding what
 * leaves it and whom it obeys. The service does the rest (link.js). Whatever
 * lets someone in, or lets more out, is asked at the terminal, of a person: it
 * doesn't run in an agent's session, and no setting says it may.
 */

const USAGE = `claude-tracker link <key id>              connect this machine to Overlook: the line its Settings → Machines shows
      --level state|conversation|screen  how much leaves it (conversation)
      --to <address>                     an Overlook of your own
claude-tracker link --status             what leaves, which browsers it obeys, how it goes
claude-tracker link --level <level>      change how much leaves it
claude-tracker link --allow <key id>     let another browser in: --may ${MAY.join(',')} (answer,run)
claude-tracker link --remove <key id>    stop obeying one: its id, or its twelve letters
claude-tracker unlink                    disconnect, whether or not Overlook can be reached`;

const LEAVES = {
  state: 'which sessions run here, whether each works, waits or is idle, its folder\'s name, how full its context is, and its cost',
  conversation: 'their titles, folders, questions and latest turns, the providers here, your fallback and board settings, the board, the outcome log, and the names of your project folders; while someone looks at Overlook\'s Machine page, what uses this machine and how full your accounts are, without their names',
  screen: 'no more than that for now, as live terminals are not built yet',
};
/** All that leaves at a level, in words: each has what is in those before it. */
const leaving = (l) => LEVELS.slice(0, LEVELS.indexOf(l) + 1).map((x) => LEAVES[x]).join('; ');
const CAN = {
  answer: 'type and answer in any session here, which is to run anything you can',
  run: 'start and stop sessions', settings: 'change the board and fallback', approve: 'let other browsers in',
};
const say = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mays = (may) => (may.length ? may.map((m) => CAN[m] ?? m).join('; ') : 'nothing but ask whether it is there');
const when = (t) => (t ? new Date(t).toLocaleString('sv') : 'never');

/** Yes or no, from the person at the terminal itself, as what is piped in is not theirs to answer with. */
async function asked(question) {
  let fd;
  try { fd = fs.openSync('/dev/tty', 'r+'); } catch { throw new Error('this is asked at a terminal, and there is none here'); }
  const input = new tty.ReadStream(fd);
  const rl = readline.createInterface({ input, output: process.stdout });
  try {
    return await new Promise((resolve) => {
      rl.on('close', () => resolve(false));   // Ctrl-C or Ctrl-D is no
      rl.question(`${question} [y/N] `, (a) => resolve(/^y(es)?$/i.test(a.trim())));
    });
  } finally { rl.close(); input.destroy(); }
}

function byPerson(what) {
  if (inAgent()) throw new Error(`${what} is for you to do at a terminal of your own, not for an agent: run it outside this session`);
}
const linked = () => { const l = linkOf(); if (!l) throw new Error('this machine is not linked to Overlook'); return l; };

/* --- connecting ----------------------------------------------------------------- */

async function link(line, { to = OVERLOOK, level = 'conversation' }) {
  byPerson('Connecting this machine');
  if (!KEY_ID.test(line ?? '')) throw new Error(`that is not a key's id: copy the line again from Settings → Machines in Overlook\n\n${USAGE}`);
  if (!LEVELS.includes(level)) throw new Error(`--level: one of ${LEVELS.join(', ')}`);
  const origin = originOf(to);
  const had = linkOf();
  if (had && !had.ended) throw new Error(`this machine is linked already, to ${shown(had.workspace.name)}: claude-tracker unlink first`);

  // Kept in memory alone until it is traded in: a second try makes another.
  const secret = crypto.randomBytes(32).toString('base64url');
  const claim = crypto.createHash('sha256').update(secret).digest('hex');
  const own = newKey();
  const version = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8')).version;
  const { body: a } = await call({ origin }, 'POST', '/link', {
    key: line, claim, machineKey: own.publicKey, name: os.hostname().replace(/\.(local|lan|home|localdomain)$/i, '').slice(0, 60) || 'machine',
    platform: { linux: 'Linux', darwin: 'macOS' }[process.platform] ?? process.platform, versions: { tracker: version }, level,
  });
  const machine = String(a.id), code = String(a.code);
  say(`\n  Connecting this machine to ${new URL(origin).host}\n\n  Code:  ${shown(code, 40)}\n`);
  say('  The page you copied the line from should show the same code. If it does, press Connect there.');
  say('  Waiting, for ten minutes at most. Ctrl-C stops.\n');

  let said = null, problem = null;
  for (const end = Date.now() + 10.5 * 60_000; !said;) {
    if (Date.now() > end) throw new Error('nobody pressed Connect in time. Run the line again');
    let wait = Math.min(10, Math.max(0.1, Number(a.everySeconds) || 2));
    try {
      const r = await call({ origin }, 'POST', '/link/claim', { id: machine, secret });
      if (r.status === 200) said = r.body;
      else if (r.body.problem && r.body.problem !== problem) say(`  ${shown(problem = r.body.problem, 300)}`);
    } catch (err) {
      if (err.status === 429) wait = err.retryAfter ?? 10;
      else if (err.code === 'used') throw new Error('Overlook gave this machine\'s token out, and it did not arrive. Disconnect the machine there, then run the line again');
      else if (err.status >= 400 && err.status < 500) throw err;
      else if (whyNot(err) !== problem) say(`  ${problem = whyNot(err)}. Trying again.`);
    }
    if (!said) await sleep(wait * 1000);
  }

  // From here the answer has a token in it, and nothing it says counts until its signature does.
  const token = /^[\w.-]{16,200}$/.test(said.token) ? said.token : null;
  const end = () => (token ? call({ origin, token }, 'POST', '/unlink', {}).catch(() => {}) : null);
  if (!token || !checkLink(said, { machine, line, code, claim, machineKey: own.publicKey })) {
    await end();
    throw new Error('what came back is not what the browser in your line signed, so nothing was trusted and this machine is not connected. Do not try again before asking Overlook why');
  }
  const person = shown(said.approvedBy, 254), name = shown(said.workspace.name, 100), label = shown(said.key.label, 60) || 'A browser';
  say(`  Workspace:    ${name}\n  Approved by:  ${person}\n  Browser:      ${label}, ${letters(line)}\n`);
  say(`  If you say yes, that browser can ${mays(MAY)}.`);
  say(`  What leaves this machine ("${level}"): ${leaving(level)}.`);
  say('  Say yes only if this is your own workspace.\n');
  if (!await asked('  Connect this machine to it?')) {
    await end();
    throw new Error('not connected. Nothing was kept here');
  }
  saveLink({ origin, machine, workspace: { id: said.workspace.id, name }, approvedBy: person, at: Date.now(), token, key: own, signed: said.signed, signature: said.signature },
    { id: line, publicKey: said.key.publicKey, label, person, may: MAY, how: 'connected this machine' }, level);
  say(`\n  Connected to ${name}.`);
  if (!await serving()) say('  The tracker is not running here, and it is what keeps the connection: claude-tracker service install');
  say('  See what leaves and who can do what: claude-tracker link --status\n  Stop it all: claude-tracker unlink');
}

async function serving() {
  try { const s = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'server.json'), 'utf8')); await checkServer(s); return !!s.port; } catch { return false; }
}

/* --- after that ------------------------------------------------------------------- */

async function allow(id, { may = 'answer,run' }) {
  byPerson('Letting a browser in');
  const l = linked();
  if (!KEY_ID.test(id)) throw new Error('--allow: the key\'s id, as Settings → Machines shows it for that browser');
  const given = String(may).split(',').map((m) => m.trim()).filter(Boolean);
  if (given.some((m) => !MAY.includes(m))) throw new Error(`--may: any of ${MAY.join(',')}`);
  const { body } = await call(l, 'GET', '/work');
  // Its key comes from Overlook, and is that browser's only if it has the id asked for.
  const k = (Array.isArray(body.browsers?.waiting) ? body.browsers.waiting : []).find((b) => b?.id === id && keyIdOf(b.publicKey) === id);
  if (!k) throw new Error(keyOf(id) ? 'that browser is let in already' : 'no browser with that key is waiting: open Settings → Machines in it and press Set up this browser');
  const label = shown(k.label, 60) || 'A browser', person = shown(k.person, 254);
  say(`\n  ${label}, of ${person}\n\n  ${letters(id)}\n\n  That browser shows these letters for itself. If it shows others, say no.`);
  say(`  It can then ${mays(given)}.\n`);
  if (!await asked('  Let it in?')) throw new Error('not let in');
  trust({ id, publicKey: k.publicKey, label, person, may: given, how: 'let in at this machine' });
  say('  Let in.');
}

function remove(which) {
  linked();
  const k = keys().find((x) => x.id === which || letters(x.id) === String(which).toUpperCase());
  if (!k) throw new Error('no such browser on this machine\'s list: claude-tracker link --status shows them');
  distrust(k.id);
  say(`${k.label} (${letters(k.id)}) is no longer obeyed.${keys().length ? '' : ' No browser is, now: claude-tracker link --allow <key id> lets one in.'}`);
}

function level(to) {
  linked();
  if (!LEVELS.includes(to)) throw new Error(`--level: one of ${LEVELS.join(', ')}`);
  if (LEVELS.indexOf(to) > LEVELS.indexOf(levelOf())) byPerson('Letting more leave this machine');
  setLevel(to);
  say(`What leaves this machine: ${leaving(to)}.${to === 'state' ? ' Overlook is told to forget the rest.' : ''}`);
}

async function unlink() {
  const l = linkOf();
  if (!l) return say('This machine is not linked to Overlook.');
  forgetLink();   // first, so nothing is obeyed from now whatever Overlook does
  say('Unlinked: nothing more is sent, and no browser can do anything here. Sessions go on as they were.');
  if (l.ended) return undefined;
  try { await call(l, 'POST', '/unlink', {}); say('Overlook has dropped what this machine told it, but for the board and outcomes, which are its history.'); } catch (err) {
    if (err.status !== 401) say(`Overlook could not be told (${whyNot(err)}): press Disconnect there too, under Settings → Machines, and it drops what this machine told it.`);
  }
  return undefined;
}

async function status() {
  const l = linkOf();
  if (!l) return say('This machine is not linked to Overlook: nothing is sent to it. To link it, run the line Overlook shows under Settings → Machines.');
  const s = seen();
  say(`Linked to ${shown(l.workspace.name)} at ${new URL(l.origin).host} since ${when(l.at)}, approved by ${l.approvedBy}`);
  if (l.ended) say(`  Ended by Overlook ${when(l.ended.at)}: ${shown(l.ended.why, 300)} Nothing is sent or obeyed. claude-tracker unlink clears it.`);
  else if (!await serving()) say('  The tracker is not running here, so nothing is sent: claude-tracker service install');
  else if (s?.error) say(`  Not reached since ${when(s.since)}: ${shown(s.error, 300)}`);
  else say(`  Last reached ${when(s?.at)}`);
  for (const x of [s?.notice, s?.dropped && `Overlook did not keep all of it: ${s.dropped}`]) if (x) say(`  ${shown(x, 500)}`);
  say(`\nWhat leaves this machine: "${levelOf()}"\n  ${leaving(levelOf())}.`);
  say('  It is sent over HTTPS to Overlook, which can read it. Nothing else here is, and nothing of the machines this one syncs with.');
  say(`\nThis machine's own key: ${letters(keyIdOf(l.key.publicKey))}\n\nBrowsers it obeys${keys().length ? '' : ': none'}`);
  for (const k of keys()) say(`  ${letters(k.id)}  ${k.label}, ${k.person}, ${k.how}\n      can ${mays(k.may)}\n      ${k.id}`);
  say('\nOverlook itself can\'t type, start or stop anything here, or add a browser: each thing asked is checked against the');
  say('keys above. It can drop a browser, end the link, and have git here look up which deploy has a commit. It serves the');
  say('page those browsers sign with, so whoever could change that page could misuse one that is open.');
  const last = lastAsked();
  if (last.length) say('\nLast asked');
  for (const e of last) say(`  ${when(e.at)}  ${e.person ? `${shown(e.person)} (${e.letters})` : 'no one it knows'}  ${shown(e.action ?? '-', 20)}${e.session ? ` in ${shown(e.session, 8)}` : ''}  ${shown(e.reason ?? e.outcome, 30)}`);
  say('\nStop obeying one: claude-tracker link --remove <letters>. Stop it all: claude-tracker unlink');
  return undefined;
}

export async function runLink(cmd, argv) {
  const flags = {}, rest = [];
  // A key's id may itself begin with dashes.
  for (let i = 0; i < argv.length; i++) {
    if (KEY_ID.test(argv[i]) || !argv[i].startsWith('--')) rest.push(argv[i]);
    else if (['--status', '--help'].includes(argv[i])) flags[argv[i].slice(2)] = true;
    else flags[argv[i].slice(2)] = argv[++i] ?? '';
  }
  try {
    const odd = Object.keys(flags).find((f) => !['status', 'help', 'allow', 'remove', 'level', 'to', 'may'].includes(f));
    if (flags.help || odd) { say(USAGE); process.exitCode = odd ? 1 : 0; } else if (cmd === 'unlink') await unlink();
    else if (rest.length) await link(rest[0], flags);
    else if ('allow' in flags) await allow(flags.allow, flags);
    else if ('remove' in flags) remove(flags.remove);
    else if ('level' in flags) level(flags.level);
    else await status();
  } catch (err) { console.error(`✗ ${whyNot(err)}`); process.exitCode = 1; }
}
