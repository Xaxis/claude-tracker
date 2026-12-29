import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { landingsOf, measureNow, landingView, queueWaits, reposOf } from '../src/landing.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-tracker-landing-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const HOUR = 3600e3, NOW = Math.floor(Date.now() / 1000) * 1000;

function repo(name) {
  const dir = path.join(TMP, 'all', name);
  fs.mkdirSync(dir, { recursive: true });
  const at = (h) => `${(NOW - h * HOUR) / 1000} +0000`;
  const git = (h, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_DATE: at(h), GIT_COMMITTER_DATE: at(h) } }).trim();
  git(0, 'init', '-q', '-b', 'main');
  return {
    dir, git,
    commit: (h, msg) => git(h, 'commit', '-q', '--allow-empty', '-m', msg),
    // What a push does to the branch's reflog, at the hour given.
    land: (h, sha = 'HEAD') => git(h, 'update-ref', '--create-reflog', '-m', 'update by push', 'refs/remotes/origin/main', sha),
  };
}

test('a commit is timed from its author date to the landing that first held it, once', async () => {
  const r = repo('my-app');
  r.commit(300, 'old'); r.land(299);
  r.commit(30, 'a'); r.commit(22, 'b'); r.land(20);            // took 10 and 2 hours
  r.git(5, 'checkout', '-q', '-b', 'side'); r.commit(5, 'c');
  r.git(4, 'checkout', '-q', 'main'); r.commit(4, 'd');
  r.git(3, 'merge', '-q', '--no-ff', '-m', 'merge', 'side'); r.land(1);   // took 4 and 3; the merge is no work of its own
  const l = landingsOf(r.dir, NOW - 14 * 24 * HOUR);
  assert.equal(l.branch, 'main');
  assert.equal(l.moves.length, 2);
  assert.deepEqual(l.commits.map((c) => c.took / HOUR).sort((a, b) => a - b), [2, 3, 4, 10]);

  // The projects folder is no repository: the ones inside it are found, and a worktree is not one more.
  r.git(0, 'worktree', 'add', '-q', '--detach', path.join(TMP, 'all', 'my-app-wt'));
  assert.deepEqual(reposOf([path.join(TMP, 'all'), r.dir]), [r.dir]);

  assert.equal(landingView(), null);
  const v = await measureNow([path.join(TMP, 'all')]);
  assert.deepEqual(landingView(), v);
  assert.equal(v.repos.length, 1);
  assert.deepEqual(v.repos[0].week, { landings: 2, commits: 4, p50: 4 * HOUR, p90: 10 * HOUR });
  assert.equal(v.repos[0].day.landings, 2);
  assert.equal(v.repos[0].before.commits, 0);
});

test('a clone\'s first entry is no landing, and a repository with no origin is left out', () => {
  const r = repo('fresh');
  r.commit(200, 'long ago');
  assert.equal(landingsOf(r.dir, 0), null);
  r.land(1);
  assert.deepEqual(landingsOf(r.dir, 0).commits, []);
});

test('queue waits come from heavy\'s log, a broken line skipped', () => {
  const f = path.join(TMP, 'heavy.jsonl');
  const line = (project, ago, wait, why) => JSON.stringify({ asked: (NOW - ago * HOUR) / 1000, project, wait, ran: 10, why, code: 0 });
  fs.writeFileSync(`${f}.1`, `${line('my-app', 2, 30, { 'waits for the load': 30 })}\n`);
  fs.writeFileSync(f, [line('my-app', 1, 90, { 'waits for the load': 80, 'at its share': 10 }), '{"asked":', line('other', 1, 0, {}), line('my-app', 50, 999, {})].join('\n'));
  assert.deepEqual(queueWaits(NOW - 24 * HOUR, f), [
    { name: 'my-app', jobs: 2, p50: 90e3, p90: 90e3, waited: 120e3, ran: 20e3, why: 'waits for the load' },
    { name: 'other', jobs: 1, p50: 0, p90: 0, waited: 0, ran: 10e3, why: null },
  ]);
  assert.deepEqual(queueWaits(0, path.join(TMP, 'none')), []);
});
