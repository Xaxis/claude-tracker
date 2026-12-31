import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { kept, tasks } from './board.js';
import { db } from './db.js';

/**
 * What a session is told when it goes on with another's work: put together by
 * the tracker from what was typed, what was said and done, git and the board,
 * since one out of usage can write nothing. What looks like a key is taken out.
 */
const PROMPTS = 6, TOOLS = 15;
const clip = (s, n) => { s = kept(s).trim(); return s.length > n ? `${s.slice(0, Math.floor(n * 2 / 3))}\n… cut here …\n${s.slice(-Math.floor(n / 3))}` : s; };
const quote = (s) => s.split('\n').map((l) => `> ${l}`).join('\n');
const git = (cwd, ...args) => new Promise((resolve) => {
  execFile('git', ['-C', cwd, ...args], { timeout: 10_000, maxBuffer: 4 << 20, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }, (err, out) => resolve(err ? null : out.trimEnd()));
});
const lines = (s, n) => { const l = s.split('\n'); return l.length > n ? [...l.slice(0, n), `… ${l.length - n} more`].join('\n') : s; };

/** The board's tasks this session has, with what is on each. */
function boardOf(project, session) {
  const out = [];
  for (const t of tasks(project).filter((x) => x.holder?.session === session)) {
    out.push(`The task it had: ${t.title} (${t.id})${t.planned ? ', given out by the director or the owner' : ''}`);
    if (t.detail) out.push(clip(t.detail, 2000));
    const said = db().prepare("SELECT kind, doc FROM board_entries WHERE task = ? AND kind IN ('result', 'decision', 'handoff') ORDER BY at DESC, n DESC LIMIT 8").all(t.id).reverse();
    for (const e of said) out.push(`- ${e.kind}: ${clip(e.doc, 900)}`);
    if (!t.planned) out.push('If you have the board\'s tools, claim it with takeover.');
  }
  return out;
}

/**
 * `from`: { who, project, cwd, session, transcript, resume }; `to`: who takes
 * over; `turns`: { total, first, last }, the first turn and the latest few,
 * the last being the one that stopped on the limit.
 */
export async function handoff({ from, to, until, turns }) {
  const asked = [];
  const { first, last } = turns;
  if (first?.prompt) asked.push(`First, it was asked:\n${quote(clip(first.prompt, 4000))}`);
  const later = last.filter((t) => t.prompt && t.n !== 1).slice(-PROMPTS);
  const open = later.pop() ?? null;
  for (const t of later) asked.push(`Then:\n${quote(clip(t.prompt, 1200))}`);
  if (open) asked.push(`Last, and not finished:\n${quote(clip(open.prompt, 4000))}`);
  const answers = last.filter((t) => t.answer && !t.error).slice(-2);
  const did = last.flatMap((t) => t.tools ?? []).slice(-TOOLS).map((x) => `- ${x.verb} ${kept(x.what ?? '')}`);
  const cwd = from.cwd;
  const [branch, head, status, stat, log] = await Promise.all([git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), git(cwd, 'log', '-1', '--format=%h %s'),
    git(cwd, 'status', '--short'), git(cwd, 'diff', '--stat', 'HEAD'), git(cwd, 'log', '-6', '--format=%h %an, %ar: %s')]);
  const rules = ['CLAUDE.md', 'AGENTS.md'].filter((f) => fs.existsSync(path.join(cwd, f)));
  const board = boardOf(from.project, from.session);
  return [
    `Go on with this work, in this folder. ${from.who} was doing it and ran out of usage${until ? ` until ${new Date(until).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : ''}. Its session has ended, so nothing else writes here on its behalf. The owner set ${to} to take over when that happens.`,
    'This was put together by claude-tracker, not by that session, so check the folder before you rely on it. Finish what was asked last, and nothing beyond it.',
    ...(rules.length ? [`This project's rules are in ${rules.join(' and ')}: read ${rules.length > 1 ? 'them' : 'it'} first.`] : []),
    `## What was asked\n\n${asked.join('\n\n') || '(nothing that can be read)'}`,
    `## How far it got\n\n${answers.map((t) => clip(t.answer, 2500)).join('\n\n') || '(it had not answered yet)'}${did.length ? `\n\nWhat it did last:\n${did.join('\n')}` : ''}`,
    head == null ? '## Git\n\nThis folder is in no git repository with a commit.'
      : `## Git\n\nOn ${branch} at ${kept(head)}\n\nNot committed:\n${kept(lines(status || '(nothing)', 40))}${stat ? `\n\n${kept(lines(stat, 40))}` : ''}\n\nLatest commits:\n${kept(log ?? '')}`,
    ...(board.length ? [`## The board\n\n${board.join('\n')}`] : []),
    ...(from.transcript ? [`The whole record, should you need it: ${from.transcript}`] : []),
  ].join('\n\n');
}
