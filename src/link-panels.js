import { overview, machinePanel, profileStates } from './api.js';
import { kept } from './board.js';
import { recentSwitches, spares } from './failover.js';
import { TIERS } from './machine.js';
import { machine } from './replica.js';
import { tildify } from './paths.js';

/**
 * The Machine page's panels, for Overlook (link.js): the limits of the accounts
 * signed in on this machine, failing over between them, and what uses its
 * cores, memory and GPU. In the shape Overlook's machine-state.schema.json sets.
 *
 * It has a name for each account, and no account's name or email is for
 * Overlook: they are "Account 1", "Account 2" here. Nor is anything of the
 * machines this one syncs with.
 */

const num = (v, d = 0) => (Number.isFinite(v) ? v : d);
const one = (v) => Math.round(num(v) * 10) / 10;
const pct = (v) => Math.max(0, Math.min(100, Math.round(num(v))));
const mb = (v) => Math.round(num(v) / 1e6) * 1e6;
const count = (v) => Math.max(0, Math.round(num(v)));
const time = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v) : null);
/** Some text, with no address in it, whoever wrote one there. */
const text = (v, n) => (v == null ? null : kept(v).replace(/[^\s<>"'(),;:=/]+@[^\s<>"'(),;:/]+/g, '[an address]').slice(0, n));
const named = (v, n) => text(v, n) || 'unnamed';
const STATES = ['off', 'ready', 'lending', 'busy', 'battery', 'unreachable'];

function accountsOf(ov, here) {
  const ids = [...here].sort();
  const called = (id) => (here.has(id) ? `Account ${ids.indexOf(id) + 1}` : 'another account');
  const alone = !ov.sync?.machines?.length;
  const accounts = ov.accounts.filter((a) => here.has(a.accountUuid)).slice(0, 40).map((a) => ({
    id: String(ids.indexOf(a.accountUuid) + 1), label: called(a.accountUuid), plan: text(a.plan?.plan, 60), planUsd: num(a.plan?.usd, null), current: !!a.isCurrent,
    windows: a.limits.slice(0, 4).map((w) => {
      const on = w.active !== false;   // one whose time is up is empty: the next request opens another
      return { kind: named(w.type, 40), label: named(w.label, 60), percent: on ? pct(w.percent) : 0, resetsAt: on ? time(w.end) : null, exact: w.confidence === 'exact', fullAt: on ? time(w.exhaustsAt) : null };
    }),
    free: a.available?.now !== false, freeAt: a.available?.now === false ? time(a.available.at) : null,
    // Spent on it everywhere: only where this machine is all there is.
    cycleCost: alone && Number.isFinite(a.billing?.spend?.cost) ? Math.round(a.billing.spend.cost) : null, renewsAt: time(a.billing?.end),
  }));
  const r = ov.recommendation;
  const use = r && !r.machine && here.has(r.accountUuid) ? { label: called(r.accountUuid), headroom: pct(r.headroom), profile: null, exact: !!r.exact } : null;
  return { accounts, use, called };
}

function failoverOf(f, called, profiles, switches) {
  // A profile's folder is often named for its account.
  const profile = (shown) => { const i = profiles.findIndex((p) => p.dir === shown); return i < 0 ? 'a profile' : profiles[i].isDefault ? 'main' : `profile ${i + 1}`; };
  return {
    on: f.mode === 'auto', at: pct(f.at),
    entries: (f.plan?.entries ?? []).slice(0, 40).map((e) => ({
      machine: null, profile: profile(e.profile), account: called(e.account), level: pct(e.level), at: pct(e.at ?? f.at), out: !!e.out, due: !!e.due, sessions: num(e.sessions, null),
      target: e.target ? { label: called(e.target.accountUuid), room: pct(e.target.room) } : null,
    })),
    // What they say names accounts.
    notices: f.plan?.notices?.length ? [{ bad: f.plan.notices.some((n) => n.level === 'bad'), text: 'Failing over needs something done on this machine, which it says there.', fix: 'claude-tracker failover' }] : [],
    switches: switches.slice(0, 10).map((s) => ({ at: num(s.ts), machine: null, profile: profile(tildify(s.profile)), from: called(s.from_account), to: called(s.to_account), ok: s.status === 'switched' })),
  };
}

/** Shown, not set: no command from there does, and who did last is a person. */
function lendingOf(l) {
  if (!l) return null;
  const job = (mine) => (j) => ({
    id: named(j.id, 80), project: mine ? named(j.project, 100) : 'another machine\'s', cmd: mine ? text(j.cmd, 160) ?? '' : '', machine: 'another machine',
    since: time(j.since), cores: Number.isFinite(j.cores) ? one(j.cores) : null,
  });
  return {
    name: text(l.name, 100), canSet: false, battery: typeof l.battery === 'boolean' ? l.battery : null,
    optedIn: (l.optedIn ?? []).slice(0, 80).map((x) => named(x, 100)), on: l.on === true, cores: count(l.cores), memGb: count(l.memGb), powerOnly: l.powerOnly !== false,
    max: { cores: count(l.max?.cores), memGb: count(l.max?.memGb) }, sends: l.sends === true, state: STATES.includes(l.state) ? l.state : 'other', why: null,
    using: { cores: one(l.using?.cores), memGb: one(l.using?.memGb) }, jobs: (l.jobs ?? []).slice(0, 20).map(job(false)), away: (l.away ?? []).slice(0, 20).map(job(true)),
    homes: (l.homes ?? []).slice(0, 10).map((h) => ({ answers: typeof h?.answers === 'boolean' ? h.answers : null })),
    day: l.day ? { ran: count(l.day.ran), sent: count(l.day.sent), cameBack: count(l.day.cameBack) } : null, updatedAt: time(l.updated), by: null,
  };
}

function machineOf(m, { id, name }) {
  return {
    id, name: named(name, 100), here: true, online: true, at: time(m.at) ?? Date.now(),
    cpu: { cores: num(m.cpu.cores), busy: one(m.cpu.busy), demand: one(m.cpu.demand), gate: num(m.cpu.gate, null), slots: num(m.cpu.slots, null), held: num(m.cpu.held), waiting: num(m.cpu.waiting) },
    mem: { total: mb(m.mem?.total), used: mb(m.mem?.used), swapUsed: mb(m.mem?.swapUsed), swapTotal: mb(m.mem?.swapTotal) },
    gpu: m.gpu ? { busy: num(m.gpu.busy, null), vramUsed: m.gpu.vramUsed == null ? null : mb(m.gpu.vramUsed), vramTotal: m.gpu.vramTotal == null ? null : mb(m.gpu.vramTotal), held: num(m.gpu.leases?.held, null), waiting: num(m.gpu.leases?.waiting, null) } : null,
    priority: { set: !!m.priority?.set, by: null, at: time(m.priority?.updated), canSet: false },
    lending: lendingOf(m.lending),
    projects: m.projects.slice(0, 80).map((p) => ({
      name: named(p.name, 100), label: named(p.label, 100), tier: TIERS.includes(p.tier) ? p.tier : 'normal', cores: one(p.cores), mem: mb(p.mem), procs: num(p.procs),
      sessions: p.sessions.filter((s) => s.sessionId).slice(0, 20).map((s) => ({ id: String(s.sessionId).slice(0, 80), name: text(s.name, 100), busy: s.status === 'busy' })),
      jobs: p.jobs.length,
      waits: p.waits.filter((w) => w.pid > 0).slice(0, 20).map((w) => ({ pid: w.pid, since: time(w.since), why: text(w.why, 300) ?? '', next: !!w.next, place: text(w.place, 100), session: text(w.session, 100) })),
      leftovers: p.leftovers.length,
    })),
    others: m.others.slice(0, 10).map((o) => ({ name: named(o.name, 100), cores: one(o.cores), mem: mb(o.mem) })),
    history: m.history.points.slice(-60).map((h) => ({ t: num(h.t), busy: one(h.busy), demand: one(h.demand) })),
  };
}

/** From what the dashboards show: `ov` the overview, `m` the machine's view or null, `here` the accounts signed in on this machine. */
export function shape({ ov, m, me, here, profiles, switches }) {
  const { accounts, use, called } = accountsOf(ov, here);
  return { at: Date.now(), accounts, use, failover: ov.failover?.mode === undefined ? null : failoverOf(ov.failover, called, profiles, switches), machines: m ? [machineOf(m, me)] : [] };
}

export function panels() {
  const profiles = profileStates();
  return shape({
    ov: overview(), m: machinePanel(), me: machine(), profiles, switches: recentSwitches(),
    here: new Set([...profiles, ...spares()].map((p) => p.accountUuid).filter(Boolean)),
  });
}
