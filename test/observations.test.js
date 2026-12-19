import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-tracker-obs-'));
process.env.CLAUDE_TRACKER_DIR = TMP;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const { db, closeDb } = await import('../src/db.js');
const live = await import('../src/accounts.js');

const MIN = 60_000;
const t0 = Date.UTC(2026, 10, 1, 9, 0);
const HOME = '/home/me/.claude', WORK = '/home/me/.claude-work';
const see = (ts, account, dir = HOME) => db().prepare("INSERT INTO account_observations (ts, config_dir, account_uuid, source) VALUES (?,?,?,'config')").run(ts, dir, account);
// A module that has kept nothing builds the resolver from every row.
let n = 0;
const fresh = async () => (await import(`../src/accounts.js?fresh=${n++}`)).accountResolver();
const times = Array.from({ length: 50 }, (_, i) => t0 - 7 * MIN + i * 5 * MIN);
// One session with no records of its own, and two whose own records, in another profile, say they are on 'work' from 09:30 and 09:50.
const answers = (resolve) => [HOME, WORK].flatMap((dir) => times.flatMap((t) => ['a-session-with-no-records', 'rec', 'rec2'].map((sid) => resolve(sid, dir, t))));
const recAt = (min, sid = 'rec') => live.accountResolver()(sid, HOME, t0 + min * MIN)[0];
const attributed = (sid) => { live.attributeSessions(); return db().prepare('SELECT account_uuid a FROM sessions WHERE session_id = ?').get(sid).a; };
const at = (min, dir = HOME) => live.accountResolver()('a-session-with-no-records', dir, t0 + min * MIN)[0];
async function asFromScratch(what) {
  assert.deepEqual(answers(live.accountResolver()), answers(await fresh()), what);
}

test('sightings are read once each, and the answers are those of reading them all: new, late and removed ones alike', async () => {
  db().prepare("INSERT INTO accounts (account_uuid) VALUES ('home'), ('work'), ('other')").run();
  for (const [sid, m] of [['rec', 30], ['rec2', 50]]) {
    db().prepare("INSERT INTO identity_points (session_id, ts, account_uuid, source, config_dir) VALUES (?, ?, 'work', 'context', '/elsewhere')").run(sid, t0 + m * MIN);
  }
  db().prepare('INSERT INTO sessions (session_id, first_ts, last_ts, config_dir) VALUES (?, ?, ?, ?)').run('started', t0 + 36 * MIN, t0 + 36 * MIN, HOME);
  for (let m = 0; m <= 60; m += 10) { see(t0 + m * MIN, 'home'); see(t0 + m * MIN, 'work', WORK); }
  await asFromScratch('the first read');
  assert.equal(at(30), 'home');
  assert.equal(at(30, WORK), 'work');
  assert.equal(recAt(45), 'work', 'its own record is newer than the login it was watched in');
  assert.equal(attributed('started'), 'home');

  see(t0 + 70 * MIN, 'other');
  await asFromScratch('a switch, read on its own');
  assert.equal(at(75), 'other');

  // Nobody watching for over 25 minutes, then a sighting again.
  see(t0 + 170 * MIN, 'home');
  await asFromScratch('a sighting after a gap');
  assert.equal(at(120), null, 'unwatched in between');

  // A peer's or an old backup's, arriving after later ones.
  see(t0 + 35 * MIN, 'other');
  await asFromScratch('a late sighting');
  assert.equal(at(36), 'other');
  assert.equal(recAt(45), 'home', 'the watched login now began at 09:40, after its own record');
  assert.equal(recAt(65, 'rec2'), 'work', 'and before the other\'s');
  assert.equal(attributed('started'), 'other', 'a session started then is attributed to it');

  db().prepare('DELETE FROM account_observations WHERE ts = ? AND config_dir = ?').run(t0 + 35 * MIN, HOME);
  await asFromScratch('a sighting removed');
  assert.equal(at(36), 'home');

  db().prepare("UPDATE account_observations SET account_uuid = 'other' WHERE ts = ? AND config_dir = ?").run(t0 + 50 * MIN, WORK);
  await asFromScratch('a sighting changed');
  assert.equal(at(52, WORK), 'other');
});

test('a change the database did not count: unseen until a row goes missing from the count, then all read again', async () => {
  const d = db();
  d.exec('DROP TRIGGER account_observations_edit_update; DROP TRIGGER account_observations_edit_delete');
  d.prepare("UPDATE account_observations SET account_uuid = 'other' WHERE ts = ? AND config_dir = ?").run(t0 + 20 * MIN, HOME);
  assert.equal(at(21), 'home', 'what it read the first time: each is read once');
  assert.equal((await fresh())('a-session-with-no-records', HOME, t0 + 21 * MIN)[0], 'other');
  d.prepare('DELETE FROM account_observations WHERE ts = ? AND config_dir = ?').run(t0 + 10 * MIN, HOME);
  see(t0 + 180 * MIN, 'home');
  await asFromScratch('one fewer than it holds, and all read again');
  assert.equal(at(21), 'other');
  // Opened again, the database has its triggers back.
  closeDb();
  assert.ok(db().prepare("SELECT 1 FROM sqlite_master WHERE name = 'account_observations_edit_delete'").get());
  await asFromScratch('after opening again');
});
