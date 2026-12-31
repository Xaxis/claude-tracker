import { DatabaseSync } from 'node:sqlite';
import { DB_PATH, ensureDataDir, privateDb } from './paths.js';
import { PRICING_ID, repriceSql } from './pricing.js';

const PRAGMAS = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
-- Several instances are normal: a terminal dashboard in one window, a web one
-- in another, plus one-shot status calls from a shell prompt. WAL lets them
-- all read concurrently, but only one may write at a time - without a busy
-- timeout the losers fail instantly with "database is locked" instead of
-- waiting the few milliseconds an ingest batch actually takes.
PRAGMA busy_timeout = 10000;
`;

const SCHEMA = `

-- Incremental ingest bookkeeping: how far into each transcript we have read.
CREATE TABLE IF NOT EXISTS files (
  path       TEXT PRIMARY KEY,
  size       INTEGER NOT NULL DEFAULT 0,
  offset     INTEGER NOT NULL DEFAULT 0,
  mtime      INTEGER NOT NULL DEFAULT 0,
  scanned_at INTEGER NOT NULL DEFAULT 0
);

-- One row per billed API response.
--
-- The key is the response's own id, NOT the transcript line's uuid. Claude Code
-- writes one JSONL line per content block, so a single response with 40 tool
-- calls lands as 40 lines - each repeating the *same* usage totals. Keying on
-- the line would count that response 40 times; keying on the response counts it
-- once, which is what was actually billed.
CREATE TABLE IF NOT EXISTS events (
  call_id         TEXT PRIMARY KEY,
  uuid            TEXT,
  ts              INTEGER NOT NULL,
  session_id      TEXT,
  request_id      TEXT,
  model           TEXT,
  input_tokens    INTEGER NOT NULL DEFAULT 0,
  output_tokens   INTEGER NOT NULL DEFAULT 0,
  thinking_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_5m  INTEGER NOT NULL DEFAULT 0,
  cache_write_1h  INTEGER NOT NULL DEFAULT 0,
  cache_read      INTEGER NOT NULL DEFAULT 0,
  web_search      INTEGER NOT NULL DEFAULT 0,
  service_tier    TEXT,
  speed           TEXT,
  cost_usd        REAL NOT NULL DEFAULT 0,
  is_sidechain    INTEGER NOT NULL DEFAULT 0,
  -- Attribution is per call, not per session: a running session follows a
  -- /login onto the new account partway through, so one session can bill
  -- several accounts. Each call records the profile it was written under and
  -- the account it resolved to at its own timestamp.
  config_dir      TEXT,
  account_uuid    TEXT,
  account_source  TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_ts      ON events(ts);
-- Covering indexes: windows, burn rates and billing sums read only (account, ts,
-- cost), and the totals cache groups by (account, session) - so neither ever has
-- to visit the table rows themselves.
DROP INDEX IF EXISTS idx_events_acct_ts;
DROP INDEX IF EXISTS idx_events_acct_sess;
CREATE INDEX IF NOT EXISTS idx_events_acct_ts_cost ON events(account_uuid, ts, cost_usd);
CREATE INDEX IF NOT EXISTS idx_events_acct_sess_ts ON events(account_uuid, session_id, ts, cost_usd);
CREATE INDEX IF NOT EXISTS idx_events_unattr  ON events(account_uuid) WHERE account_uuid IS NULL;
DROP INDEX IF EXISTS idx_events_session;
CREATE INDEX IF NOT EXISTS idx_events_session_ts ON events(session_id, ts);
CREATE INDEX IF NOT EXISTS idx_events_model   ON events(model);

-- Per-session rollup, including which account owns it.
CREATE TABLE IF NOT EXISTS sessions (
  session_id      TEXT PRIMARY KEY,
  first_ts        INTEGER,
  last_ts         INTEGER,
  cwd             TEXT,
  project         TEXT,
  git_branch      TEXT,
  version         TEXT,
  entrypoint      TEXT,
  config_dir      TEXT,   -- the Claude profile this session was recorded under
  user_email      TEXT,   -- signed-in address, when the session recorded one
  account_uuid    TEXT,
  account_source  TEXT,   -- 'bridge' | 'profile' | 'observed' | 'inferred' | null
  reported_cost   REAL
);
CREATE INDEX IF NOT EXISTS idx_sessions_config ON sessions(config_dir);
CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions(account_uuid);
CREATE INDEX IF NOT EXISTS idx_sessions_last    ON sessions(last_ts);

-- Accounts we know about, however we learned of them.
CREATE TABLE IF NOT EXISTS accounts (
  account_uuid      TEXT PRIMARY KEY,
  email             TEXT,
  display_name      TEXT,
  label             TEXT,
  org_uuid          TEXT,
  org_name          TEXT,
  rate_limit_tier   TEXT,
  subscription_type TEXT,
  billing_type      TEXT,
  subscription_at   TEXT,   -- ISO date the subscription started; anchors the cycle
  config_dir        TEXT,   -- profile this account is signed into, when known
  first_seen        INTEGER,
  last_seen         INTEGER
);

-- Hard evidence: the API told us a limit was hit and when it resets.
CREATE TABLE IF NOT EXISTS limit_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ts            INTEGER NOT NULL,
  session_id    TEXT,
  account_uuid  TEXT,
  limit_type    TEXT NOT NULL,       -- 'five_hour' | 'seven_day'
  resets_at     INTEGER NOT NULL,    -- epoch seconds
  status        TEXT,
  overage       TEXT,
  config_dir    TEXT,                -- the profile it was recorded under
  UNIQUE(limit_type, resets_at, session_id)
);
CREATE INDEX IF NOT EXISTS idx_limit_ts ON limit_events(ts);

-- Sightings of "this account was signed into this profile at this time", from
-- the live watcher and from each profile's config backups. A profile holds one
-- account at a time, so these form a per-profile timeline that dates any session
-- recorded under it.
CREATE TABLE IF NOT EXISTS account_observations (
  ts           INTEGER NOT NULL,
  config_dir   TEXT NOT NULL DEFAULT '',
  account_uuid TEXT NOT NULL,
  email        TEXT,
  source       TEXT,
  PRIMARY KEY (ts, config_dir)
);
CREATE INDEX IF NOT EXISTS idx_obs_dir ON account_observations(config_dir, ts);

-- Dated statements, from inside a session's own transcript, of which account it
-- was running as. Claude Code writes a session_context record with the signed-in
-- email when a session starts and again whenever the account changes, so these
-- mark the exact moment a running session switched. Bridge records carry an
-- owner but no timestamp; they are dated by the line after them.
--
-- Each record keeps the profile it was written under, as calls do. A session
-- is not tied to one: carried to another machine and resumed there, it goes on
-- writing records under that machine's profile, which say nothing about the
-- profile it started in.
CREATE TABLE IF NOT EXISTS identity_points (
  session_id   TEXT NOT NULL,
  ts           INTEGER NOT NULL,
  email        TEXT,
  account_uuid TEXT,
  source       TEXT NOT NULL,       -- 'context' | 'bridge'
  config_dir   TEXT,
  PRIMARY KEY (session_id, ts, source)
);

-- Learned capacity per (account, limit_type), produced by calibrate.js.
CREATE TABLE IF NOT EXISTS calibration (
  account_uuid TEXT NOT NULL,
  limit_type   TEXT NOT NULL,
  capacity     REAL NOT NULL,      -- quota units (USD-equivalent) per window
  samples      INTEGER NOT NULL DEFAULT 0,
  confidence   TEXT,               -- 'measured' | 'partial' | 'default'
  updated_at   INTEGER,
  PRIMARY KEY (account_uuid, limit_type)
);

-- Exact plan utilization, as Claude Code itself reports it to each session's
-- status line. Ground truth for the bars wherever a session has run recently.
CREATE TABLE IF NOT EXISTS utilization (
  ts           INTEGER NOT NULL,
  session_id   TEXT NOT NULL,
  config_dir   TEXT,
  account_uuid TEXT,
  limit_type   TEXT NOT NULL,       -- 'five_hour' | 'seven_day' | 'spend_limit'
  pct          REAL NOT NULL,       -- 0-100
  resets_at    INTEGER,             -- epoch ms
  PRIMARY KEY (session_id, limit_type, ts)
);
CREATE INDEX IF NOT EXISTS idx_util_acct ON utilization(account_uuid, limit_type, ts);
CREATE INDEX IF NOT EXISTS idx_util_reset ON utilization(account_uuid, limit_type, resets_at);

-- Notifications already sent, so several tracker processes never repeat one.
CREATE TABLE IF NOT EXISTS notifications (
  key TEXT PRIMARY KEY,
  ts  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- Syncing with trackers on other machines (see replica.js).
--
-- Most synced tables only ever gain rows, so a peer resumes from the last rowid
-- it received. Sessions and accounts are updated in place, so every change to
-- one is logged here instead, and a peer resumes from the last seq it received.
-- The triggers delete and re-insert rather than INSERT OR REPLACE: a trigger
-- takes the conflict policy of the statement that fired it, and an upsert's is
-- to abort.
CREATE TABLE IF NOT EXISTS sync_dirty (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  tbl TEXT NOT NULL,
  key TEXT NOT NULL,
  UNIQUE (tbl, key)
);
CREATE TRIGGER IF NOT EXISTS sessions_sync_insert AFTER INSERT ON sessions
BEGIN DELETE FROM sync_dirty WHERE tbl = 'sessions' AND key = NEW.session_id;
      INSERT INTO sync_dirty (tbl, key) VALUES ('sessions', NEW.session_id); END;
CREATE TRIGGER IF NOT EXISTS sessions_sync_update AFTER UPDATE ON sessions
WHEN OLD.first_ts IS NOT NEW.first_ts OR OLD.last_ts IS NOT NEW.last_ts OR OLD.cwd IS NOT NEW.cwd
  OR OLD.project IS NOT NEW.project OR OLD.git_branch IS NOT NEW.git_branch OR OLD.version IS NOT NEW.version
  OR OLD.entrypoint IS NOT NEW.entrypoint OR OLD.config_dir IS NOT NEW.config_dir
  OR OLD.user_email IS NOT NEW.user_email OR OLD.reported_cost IS NOT NEW.reported_cost
  -- A bridge record is evidence; any other account on a session is a conclusion.
  OR ((OLD.account_source = 'bridge' OR NEW.account_source = 'bridge')
      AND (OLD.account_uuid IS NOT NEW.account_uuid OR OLD.account_source IS NOT NEW.account_source))
BEGIN DELETE FROM sync_dirty WHERE tbl = 'sessions' AND key = NEW.session_id;
      INSERT INTO sync_dirty (tbl, key) VALUES ('sessions', NEW.session_id); END;
CREATE TRIGGER IF NOT EXISTS accounts_sync_insert AFTER INSERT ON accounts
BEGIN DELETE FROM sync_dirty WHERE tbl = 'accounts' AND key = NEW.account_uuid;
      INSERT INTO sync_dirty (tbl, key) VALUES ('accounts', NEW.account_uuid); END;
CREATE TRIGGER IF NOT EXISTS accounts_sync_update AFTER UPDATE ON accounts
WHEN OLD.email IS NOT NEW.email OR OLD.display_name IS NOT NEW.display_name OR OLD.label IS NOT NEW.label
  OR OLD.org_uuid IS NOT NEW.org_uuid OR OLD.org_name IS NOT NEW.org_name
  OR OLD.rate_limit_tier IS NOT NEW.rate_limit_tier OR OLD.subscription_type IS NOT NEW.subscription_type
  OR OLD.billing_type IS NOT NEW.billing_type OR OLD.subscription_at IS NOT NEW.subscription_at
  OR OLD.config_dir IS NOT NEW.config_dir OR OLD.first_seen IS NOT NEW.first_seen OR OLD.last_seen IS NOT NEW.last_seen
BEGIN DELETE FROM sync_dirty WHERE tbl = 'accounts' AND key = NEW.account_uuid;
      INSERT INTO sync_dirty (tbl, key) VALUES ('accounts', NEW.account_uuid); END;

-- A count of changes to what the account resolver is built from (accounts.js),
-- kept by the database so every process's writes move it. The resolver used to
-- tell by counting those tables, a tenth of a second spent several times a
-- second; this is one row. A reading is news only when it opens a window for
-- its session, and an account settled on a call or reading is the resolver's
-- output, not its input.
CREATE TABLE IF NOT EXISTS revs (
  name TEXT PRIMARY KEY,
  n    INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS identity_points_rev_insert AFTER INSERT ON identity_points
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS identity_points_rev_update AFTER UPDATE ON identity_points
WHEN OLD.session_id IS NOT NEW.session_id OR OLD.ts IS NOT NEW.ts OR OLD.email IS NOT NEW.email
  OR OLD.account_uuid IS NOT NEW.account_uuid OR OLD.source IS NOT NEW.source OR OLD.config_dir IS NOT NEW.config_dir
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS identity_points_rev_delete AFTER DELETE ON identity_points
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS account_observations_rev_insert AFTER INSERT ON account_observations
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS account_observations_rev_update AFTER UPDATE ON account_observations
WHEN OLD.ts IS NOT NEW.ts OR OLD.config_dir IS NOT NEW.config_dir OR OLD.account_uuid IS NOT NEW.account_uuid
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS account_observations_rev_delete AFTER DELETE ON account_observations
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
-- Sightings are only ever added, and the tracker reads only the new ones (accounts.js); should one change or go, all again.
CREATE TRIGGER IF NOT EXISTS account_observations_edit_update AFTER UPDATE ON account_observations
WHEN OLD.ts IS NOT NEW.ts OR OLD.config_dir IS NOT NEW.config_dir OR OLD.account_uuid IS NOT NEW.account_uuid
BEGIN INSERT INTO revs (name, n) VALUES ('observations', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS account_observations_edit_delete AFTER DELETE ON account_observations
BEGIN INSERT INTO revs (name, n) VALUES ('observations', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS accounts_rev_insert AFTER INSERT ON accounts
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS accounts_rev_update AFTER UPDATE ON accounts
WHEN OLD.account_uuid IS NOT NEW.account_uuid OR OLD.email IS NOT NEW.email
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS accounts_rev_delete AFTER DELETE ON accounts
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS sessions_rev_insert AFTER INSERT ON sessions
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS sessions_rev_update AFTER UPDATE ON sessions
WHEN OLD.session_id IS NOT NEW.session_id OR OLD.config_dir IS NOT NEW.config_dir
  OR OLD.account_uuid IS NOT NEW.account_uuid OR OLD.first_ts IS NOT NEW.first_ts
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS sessions_rev_delete AFTER DELETE ON sessions
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS limit_events_rev_insert AFTER INSERT ON limit_events
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS limit_events_rev_update AFTER UPDATE ON limit_events
WHEN OLD.ts IS NOT NEW.ts OR OLD.session_id IS NOT NEW.session_id OR OLD.limit_type IS NOT NEW.limit_type
  OR OLD.resets_at IS NOT NEW.resets_at OR OLD.overage IS NOT NEW.overage OR OLD.config_dir IS NOT NEW.config_dir
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS limit_events_rev_delete AFTER DELETE ON limit_events
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS utilization_rev_insert AFTER INSERT ON utilization
WHEN NOT EXISTS (SELECT 1 FROM utilization u WHERE u.session_id = NEW.session_id AND u.limit_type = NEW.limit_type
  AND u.resets_at IS NEW.resets_at AND u.rowid <> NEW.rowid)
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS utilization_rev_update AFTER UPDATE ON utilization
WHEN OLD.ts IS NOT NEW.ts OR OLD.session_id IS NOT NEW.session_id OR OLD.limit_type IS NOT NEW.limit_type
  OR OLD.resets_at IS NOT NEW.resets_at OR OLD.config_dir IS NOT NEW.config_dir
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;
CREATE TRIGGER IF NOT EXISTS utilization_rev_delete AFTER DELETE ON utilization
BEGIN INSERT INTO revs (name, n) VALUES ('resolver', 1) ON CONFLICT (name) DO UPDATE SET n = n + 1; END;

-- How far this tracker has read each table of each other machine's index.
CREATE TABLE IF NOT EXISTS sync_cursors (
  machine_id TEXT NOT NULL,
  tbl        TEXT NOT NULL,
  cursor     INTEGER NOT NULL,
  PRIMARY KEY (machine_id, tbl)
);

-- Other machines this tracker has synced with, and what each last said was
-- running there.
CREATE TABLE IF NOT EXISTS sync_machines (
  machine_id TEXT PRIMARY KEY,
  name       TEXT,
  epoch      TEXT,
  last_seen  INTEGER,
  state      TEXT,
  state_at   INTEGER,
  drives     INTEGER NOT NULL DEFAULT 0    -- whether the owner lets it drive this machine (drive.js)
);

-- Other coding agents - Codex, Gemini CLI and the like (see agents.js and providers/).
--
-- Kept apart from Claude's tables on purpose: nothing an agent records is
-- evidence about a Claude account, and Claude's attribution, windows,
-- calibration and failover never read these. A tracker from before them
-- neither has nor is sent them.
--
-- One row per API call, keyed '<provider>:<session>:<n>', or '<provider>:<uid>'
-- where the agent has an id that holds across files. Tokens are split the
-- way every provider bills them: prompt tokens read fresh, read from a cache
-- and written to one, and output with its reasoning apart.
CREATE TABLE IF NOT EXISTS agent_calls (
  call_id          TEXT PRIMARY KEY,
  provider         TEXT NOT NULL,
  ts               INTEGER NOT NULL,
  session_id       TEXT,
  model            TEXT,
  input_tokens     INTEGER NOT NULL DEFAULT 0,
  cached_tokens    INTEGER NOT NULL DEFAULT 0,
  cache_write      INTEGER NOT NULL DEFAULT 0,
  output_tokens    INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  context_tokens   INTEGER NOT NULL DEFAULT 0,   -- the whole prompt this call sent
  cost_usd         REAL NOT NULL DEFAULT 0,      -- at the provider's list API prices
  config_dir       TEXT,                         -- the agent's home it was recorded under
  account          TEXT                          -- '<provider>:<id>', signed into that home
);
CREATE INDEX IF NOT EXISTS idx_agent_calls_ts ON agent_calls(ts, provider, cost_usd);
CREATE INDEX IF NOT EXISTS idx_agent_calls_session ON agent_calls(session_id, ts);
CREATE INDEX IF NOT EXISTS idx_agent_calls_account ON agent_calls(account, ts, cost_usd);

CREATE TABLE IF NOT EXISTS agent_sessions (
  session_id TEXT PRIMARY KEY,
  provider   TEXT NOT NULL,
  first_ts   INTEGER,
  last_ts    INTEGER,
  cwd        TEXT,
  project    TEXT,
  model      TEXT,
  version    TEXT,
  title      TEXT,
  config_dir TEXT,
  account    TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_sessions_last ON agent_sessions(last_ts);

CREATE TABLE IF NOT EXISTS agent_accounts (
  account    TEXT PRIMARY KEY,                 -- '<provider>:<id>'
  provider   TEXT NOT NULL,
  email      TEXT,
  name       TEXT,
  plan       TEXT,
  label      TEXT,
  config_dir TEXT,                             -- the home it was last seen signed into
  first_seen INTEGER,
  last_seen  INTEGER
);

-- What an agent said of its account's limits: a reading (Codex reports how full
-- each window is with every response) or a refusal. One row per change.
CREATE TABLE IF NOT EXISTS agent_limits (
  ts             INTEGER NOT NULL,
  session_id     TEXT NOT NULL,
  provider       TEXT NOT NULL,
  account        TEXT,
  limit_type     TEXT NOT NULL,
  window_minutes INTEGER,
  pct            REAL NOT NULL,                -- 0-100
  resets_at      INTEGER,                      -- epoch ms
  status         TEXT,                         -- 'reading' | 'refused'
  config_dir     TEXT,
  PRIMARY KEY (session_id, limit_type, ts)
);
CREATE INDEX IF NOT EXISTS idx_agent_limits_acct ON agent_limits(account, limit_type, ts);

-- How far each agent's session file has been read, and what reading it needs to
-- carry on: the session, model and totals a file states once, near its start.
CREATE TABLE IF NOT EXISTS agent_files (
  path     TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  size     INTEGER NOT NULL DEFAULT 0,
  offset   INTEGER NOT NULL DEFAULT 0,
  mtime    INTEGER NOT NULL DEFAULT 0,
  state    TEXT
);

CREATE TRIGGER IF NOT EXISTS agent_sessions_sync_insert AFTER INSERT ON agent_sessions
BEGIN DELETE FROM sync_dirty WHERE tbl = 'agent_sessions' AND key = NEW.session_id;
      INSERT INTO sync_dirty (tbl, key) VALUES ('agent_sessions', NEW.session_id); END;
CREATE TRIGGER IF NOT EXISTS agent_sessions_sync_update AFTER UPDATE ON agent_sessions
WHEN OLD.first_ts IS NOT NEW.first_ts OR OLD.last_ts IS NOT NEW.last_ts OR OLD.cwd IS NOT NEW.cwd
  OR OLD.project IS NOT NEW.project OR OLD.model IS NOT NEW.model OR OLD.version IS NOT NEW.version
  OR OLD.title IS NOT NEW.title OR OLD.config_dir IS NOT NEW.config_dir OR OLD.account IS NOT NEW.account
BEGIN DELETE FROM sync_dirty WHERE tbl = 'agent_sessions' AND key = NEW.session_id;
      INSERT INTO sync_dirty (tbl, key) VALUES ('agent_sessions', NEW.session_id); END;
CREATE TRIGGER IF NOT EXISTS agent_accounts_sync_insert AFTER INSERT ON agent_accounts
BEGIN DELETE FROM sync_dirty WHERE tbl = 'agent_accounts' AND key = NEW.account;
      INSERT INTO sync_dirty (tbl, key) VALUES ('agent_accounts', NEW.account); END;
CREATE TRIGGER IF NOT EXISTS agent_accounts_sync_update AFTER UPDATE ON agent_accounts
WHEN OLD.email IS NOT NEW.email OR OLD.name IS NOT NEW.name OR OLD.plan IS NOT NEW.plan OR OLD.label IS NOT NEW.label
  OR OLD.config_dir IS NOT NEW.config_dir OR OLD.first_seen IS NOT NEW.first_seen OR OLD.last_seen IS NOT NEW.last_seen
BEGIN DELETE FROM sync_dirty WHERE tbl = 'agent_accounts' AND key = NEW.account;
      INSERT INTO sync_dirty (tbl, key) VALUES ('agent_accounts', NEW.account); END;

-- Profiles signed into another account because theirs ran low (see failover.js).
DROP TABLE IF EXISTS failovers;
CREATE TABLE IF NOT EXISTS switches (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  ts           INTEGER NOT NULL,
  profile      TEXT NOT NULL,
  from_account TEXT,
  to_account   TEXT,
  spare        TEXT,               -- the spare the new sign-in came from
  status       TEXT,               -- 'switched' | 'failed'
  error        TEXT
);

-- Machines this tracker connects to over ssh, and how that is going.
CREATE TABLE IF NOT EXISTS sync_peers (
  target     TEXT PRIMARY KEY,
  command    TEXT,
  added_at   INTEGER,
  machine_id TEXT,
  status     TEXT,
  error      TEXT,
  status_at  INTEGER
);

-- How far each running session's transcript has been followed (see panes.js),
-- so a restart carries on where it left off instead of repeating or skipping.
CREATE TABLE IF NOT EXISTS pane_reads (
  session_id TEXT PRIMARY KEY,
  path       TEXT NOT NULL,
  offset     INTEGER NOT NULL,
  at         INTEGER
);

-- Where each turn of a running session's transcript starts, by byte (see
-- turns.js), and how far it has been read: so a restart carries on from there
-- rather than reading transcripts of gigabytes again.
CREATE TABLE IF NOT EXISTS turn_index (
  session_id TEXT PRIMARY KEY,
  path       TEXT NOT NULL,
  ino        INTEGER,
  scanned    INTEGER NOT NULL,
  starts     TEXT NOT NULL,
  origins    INTEGER NOT NULL DEFAULT 0,
  at         INTEGER
);

-- The Slack thread each session is carried in (see bridge.js). A /clear starts
-- a new conversation in the same pane, which keeps its thread.
CREATE TABLE IF NOT EXISTS slack_threads (
  session_id TEXT PRIMARY KEY,
  machine_id TEXT,                 -- null: this machine
  channel    TEXT NOT NULL,
  ts         TEXT NOT NULL,        -- the thread's first message, which shows the session
  name       TEXT,                 -- what the thread calls it, for when it is gone
  muted      INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  ended_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_slack_threads_ts ON slack_threads(channel, ts);

-- What the director, a local service driving sessions through the tracker's
-- API, is told (see director.js): kept a week, numbered so it can say what it
-- has taken. AUTOINCREMENT: a number is never handed out twice, even after
-- the newest rows are pruned.
CREATE TABLE IF NOT EXISTS director_events (
  seq     INTEGER PRIMARY KEY AUTOINCREMENT,
  at      INTEGER NOT NULL,
  session TEXT,
  kind    TEXT NOT NULL,
  detail  TEXT
);
CREATE INDEX IF NOT EXISTS idx_director_events_at ON director_events(at);

-- Sessions the director may type into: ones it started, or the owner handed it.
CREATE TABLE IF NOT EXISTS director_sessions (
  session_id TEXT PRIMARY KEY,
  since      INTEGER NOT NULL,
  how        TEXT NOT NULL           -- started | handed
);

-- The director's messages in its Slack thread, so only those are ever edited,
-- and a tap or a reply is known for the choice it answers.
CREATE TABLE IF NOT EXISTS director_posts (
  ts       TEXT PRIMARY KEY,
  channel  TEXT NOT NULL,
  ref      TEXT,
  kind     TEXT NOT NULL,
  text     TEXT NOT NULL,
  choices  TEXT,                     -- JSON [{ key, label }] while open; null once answered
  at       INTEGER NOT NULL
);

-- The board (board.js): entries sessions write for each other, each written
-- once. seq orders those that change a task, given by the machine it was made on.
CREATE TABLE IF NOT EXISTS board_entries (
  n          INTEGER PRIMARY KEY AUTOINCREMENT,
  id         TEXT NOT NULL UNIQUE,         -- <machine that wrote it>:<random>
  at         INTEGER NOT NULL,
  seq        INTEGER,
  project    TEXT NOT NULL,
  task       TEXT,
  kind       TEXT NOT NULL,
  by_kind    TEXT NOT NULL,                -- session, director or owner
  session    TEXT,
  name       TEXT,
  machine    TEXT NOT NULL,                -- the writer's
  to_session TEXT,
  to_name    TEXT,
  ref        TEXT,                         -- what a planner's own store calls it
  doc        TEXT NOT NULL,
  via        TEXT                          -- the synced machine it came from, whoever it says wrote it; null: written here
);
CREATE INDEX IF NOT EXISTS board_entries_task ON board_entries(task, seq);
CREATE INDEX IF NOT EXISTS board_entries_project ON board_entries(project, kind);
CREATE TABLE IF NOT EXISTS board_reads (
  entry   TEXT NOT NULL,
  session TEXT NOT NULL,
  at      INTEGER NOT NULL,
  PRIMARY KEY (entry, session)
);

-- Work that went on, or was asked about going on, with another provider once
-- every account of its own was out (fallback.js).
CREATE TABLE IF NOT EXISTS moves (
  id            TEXT PRIMARY KEY,
  at            INTEGER NOT NULL,
  changed       INTEGER NOT NULL,
  project       TEXT,
  cwd           TEXT NOT NULL,
  from_provider TEXT NOT NULL,
  from_session  TEXT NOT NULL,
  name          TEXT,                      -- its tmux session's
  socket        TEXT,                      -- the tmux server it is on, and the next one's
  owner         TEXT NOT NULL,             -- 'owner' | 'director': whose it is, and the next one's
  to_provider   TEXT NOT NULL,
  model         TEXT,
  effort        TEXT,
  until         INTEGER,                   -- when the first account of its own is back, where known
  mode          TEXT NOT NULL,             -- 'ask' | 'auto'
  status        TEXT NOT NULL,             -- fallback.js says which there are
  why           TEXT,
  handoff       TEXT,                      -- what the next one is told, from before the first is stopped
  to_session    TEXT,
  to_tmux       TEXT,
  tries         INTEGER NOT NULL DEFAULT 1,
  posted        TEXT                       -- the Slack question: { channel, ts }
);

-- Sessions started for a planner's own name for the work (its ref), so asking
-- again gives the one started and never a second (director.js, startOnce).
CREATE TABLE IF NOT EXISTS director_starts (
  ref     TEXT PRIMARY KEY,                -- <director|owner>:<its ref>
  at      INTEGER NOT NULL,
  socket  TEXT,                            -- the tmux server it was put on
  pane    TEXT,
  tmux    TEXT,
  cwd     TEXT NOT NULL,
  profile TEXT,
  prompt  TEXT,                            -- its first message, until that is typed
  session TEXT,                            -- once it is up
  provider TEXT DEFAULT 'claude-code',     -- whose; one kept by a tracker that did not say was Claude Code's
  writes  INTEGER                          -- whether it was started so it may write; null: by a tracker that did not say
);
`;

/**
 * Bump when the schema changes. Nothing is thrown away on an upgrade: Claude
 * Code deletes old transcripts, so history this index holds may exist nowhere
 * else, and account details come from config snapshots that rotate away.
 */
const SCHEMA_VERSION = 7;

function ensureSchema(d) {
  // The version has to be read before the schema is applied: an old table plus
  // a new index over a column it lacks is an error, not a no-op.
  d.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
  const row = d.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  const have = row ? Number(row.value) : 0;

  const fresh = !d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='events'").get();
  if (have === SCHEMA_VERSION || fresh) {
    const logged = !!d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sync_dirty'").get();
    d.exec(SCHEMA);
    // Added without a new version, which would have every machine sync from the start again.
    if (!d.prepare("SELECT 1 FROM pragma_table_info('director_starts') WHERE name = 'provider'").get()) d.exec("ALTER TABLE director_starts ADD COLUMN provider TEXT DEFAULT 'claude-code'");
    if (!d.prepare("SELECT 1 FROM pragma_table_info('director_starts') WHERE name = 'writes'").get()) d.exec('ALTER TABLE director_starts ADD COLUMN writes INTEGER');
    if (!d.prepare("SELECT 1 FROM pragma_table_info('board_entries') WHERE name = 'via'").get()) d.exec('ALTER TABLE board_entries ADD COLUMN via TEXT');
    // Those a version from before this took in, which may also have run again since: known by the machine their id names.
    d.exec(`UPDATE board_entries SET via = substr(id, 1, instr(id, ':') - 1) WHERE via IS NULL AND EXISTS (SELECT 1 FROM meta WHERE key = 'machine_id')
      AND substr(id, 1, instr(id, ':') - 1) IS NOT (SELECT value FROM meta WHERE key = 'machine_id')`);
    // Those synced with before this could be said go on as they did; one met from now on starts without it.
    if (!d.prepare("SELECT 1 FROM pragma_table_info('sync_machines') WHERE name = 'drives'").get()) d.exec('ALTER TABLE sync_machines ADD COLUMN drives INTEGER NOT NULL DEFAULT 0; UPDATE sync_machines SET drives = 1');
    d.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('drives_since', ?)").run(String(Date.now()));
    // An index from before syncing existed has sessions and accounts no change
    // was ever logged for; log them all once, so a peer's first sync gets them.
    if (!logged) {
      d.exec(`INSERT OR IGNORE INTO sync_dirty (tbl, key) SELECT 'accounts', account_uuid FROM accounts;
              INSERT OR IGNORE INTO sync_dirty (tbl, key) SELECT 'sessions', session_id FROM sessions;`);
    }
    d.prepare(`INSERT INTO meta (key, value) VALUES ('schema_version', ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(SCHEMA_VERSION));
    return;
  }

  // Rename every table aside, recreate it from the new schema, and refill it
  // with every column the two versions share. Indexes are dropped first: they
  // follow a renamed table, and would stop the new table from getting its own.
  const tables = d.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'
    AND name NOT LIKE 'sqlite_%' AND name != 'meta'`).all().map((r) => r.name);
  const q = (id) => `"${id.replace(/"/g, '""')}"`;
  d.exec('BEGIN IMMEDIATE');
  try {
    // Triggers would follow their tables aside too, and keep the new tables from
    // getting their own.
    for (const { name } of d.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) {
      d.exec(`DROP TRIGGER ${q(name)}`);
    }
    for (const t of tables) {
      for (const { name } of d.prepare(`SELECT name FROM sqlite_master
          WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`).all(t)) d.exec(`DROP INDEX ${q(name)}`);
      d.exec(`ALTER TABLE ${q(t)} RENAME TO ${q(t + '__old')}`);
    }
    d.exec(SCHEMA);
    for (const t of tables) {
      const newCols = new Set(d.prepare(`PRAGMA table_info(${q(t)})`).all().map((c) => c.name));
      const shared = d.prepare(`PRAGMA table_info(${q(t + '__old')})`).all().map((c) => c.name).filter((c) => newCols.has(c));
      if (shared.length) {
        const cols = shared.map(q).join(', ');
        d.exec(`INSERT OR IGNORE INTO ${q(t)} (${cols}) SELECT ${cols} FROM ${q(t + '__old')}`);
        if (t === 'sync_machines' && !shared.includes('drives')) d.exec('UPDATE sync_machines SET drives = 1');
      }
      d.exec(`DROP TABLE ${q(t + '__old')}`);
    }
    d.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('drives_since', ?)").run(String(Date.now()));
    // Rows were renumbered, so where other machines had read up to no longer
    // means anything: a new epoch has them start over.
    d.prepare("DELETE FROM meta WHERE key = 'sync_epoch'").run();
    d.prepare(`INSERT INTO meta (key, value) VALUES ('schema_version', ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(SCHEMA_VERSION));
    d.exec('COMMIT');
  } catch (err) {
    try { d.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

let _db = null;

export function db() {
  if (_db) return _db;
  if (process.env.NODE_TEST_CONTEXT && !process.env.CLAUDE_TRACKER_DIR) throw new Error('a test has to set CLAUDE_TRACKER_DIR before it loads the tracker: this would be the real index');
  ensureDataDir();
  _db = new DatabaseSync(privateDb(DB_PATH));
  _db.exec(PRAGMAS);
  ensureSchema(_db);
  repriceIfChanged(_db);
  return _db;
}

/**
 * Every stored call priced again by the current table, once each time it changes.
 * Calibration sums these costs: a window holding calls priced by two tables would
 * measure neither. Peers price what they receive themselves, so nothing is re-sent.
 */
function repriceIfChanged(d) {
  const priced = () => d.prepare("SELECT value FROM meta WHERE key = 'pricing'").get()?.value === PRICING_ID;
  if (priced()) return;
  d.exec('BEGIN IMMEDIATE');
  try {
    // Another process may have done it while this one waited for the lock.
    if (priced()) { d.exec('COMMIT'); return; }
    for (const { model } of d.prepare('SELECT DISTINCT model FROM events').all()) {
      d.prepare(`UPDATE events SET cost_usd = ${repriceSql(model)} WHERE model IS ?`).run(model);
    }
    d.prepare(`INSERT INTO meta (key, value) VALUES ('pricing', ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(PRICING_ID);
    d.exec('COMMIT');
  } catch (err) {
    try { d.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

export function getMeta(key, fallback = null) {
  const row = db().prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setMeta(key, value) {
  db()
    .prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

/**
 * Run fn inside a transaction, rolling back on throw.
 *
 * IMMEDIATE takes the write lock up front. A plain BEGIN reads first and asks
 * for the lock at its first write - and if another process has written since
 * that read, SQLite refuses at once ("database is locked", busy snapshot) with
 * no busy timeout to wait it out. With a tracker service committing every few
 * seconds, a long re-attribution in a second process hit that every time.
 */
export function tx(fn) {
  const d = db();
  d.exec('BEGIN IMMEDIATE');
  try {
    const out = fn(d);
    d.exec('COMMIT');
    return out;
  } catch (err) {
    try { d.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

export function closeDb() {
  if (_db) { _db.close(); _db = null; }
}
