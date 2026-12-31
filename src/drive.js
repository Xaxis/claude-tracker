import { getMeta } from './db.js';
import { machine, machineCalled, mayDrive, peerIs, setDrives } from './replica.js';

/**
 * What a synced machine may do here. Syncing shares records; starting a session,
 * typing into one, setting priorities or deleting files is another matter, and
 * waits for the owner of this machine to allow that machine: `claude-tracker sync drive`.
 */

const refused = (message) => Object.assign(new Error(message), { status: 409 });

/** Throws unless the owner lets that machine drive this one. */
export function checkDrives(id) {
  if (mayDrive(id)) return;
  const name = machineCalled(id);
  throw refused(`${machine().name} is not driven from ${name}: \`claude-tracker sync drive ${name} on\` there allows it`);
}

/**
 * A machine reached over ssh says itself which one it is. Reached a new way, it
 * is not taken at its word: one calling itself a machine that may drive this one may
 * not, until the owner says so again. Noted even where the connection is refused as a
 * second one, or that would be asked much later, on a day the first is down. One dialed
 * since before there was such a setting, and never noted, goes on as it did.
 */
export function reachedBy(peer, id) {
  if (peer.machine_id === id) return;
  const since = Number(getMeta('drives_since'));
  if (peer.machine_id || !(peer.added_at < since)) setDrives(id, false);
  peerIs(peer.target, id);
}

/**
 * What a synced machine's Slack asks of a session here, with only what it needs
 * to say. Never what a start's environment is, which tmux server it goes on or
 * how it is marked: those are this tracker's own. `started`: the panes it has
 * had started here, and so may look at and answer before their agent is up.
 */
export function peerOp(op, started) {
  switch (op?.op) {
    case 'screen': return { op: 'screen', sessionId: op.sessionId, ansi: !!op.ansi };
    case 'type': return { op: 'type', sessionId: op.sessionId, text: op.text, files: op.files };
    case 'keys': return { op: 'keys', sessionId: op.sessionId, keys: op.keys };
    case 'launch': return { op: 'launch', ...(op.provider != null ? { provider: op.provider } : {}), dir: op.dir, prompt: op.prompt };
    case 'early': {
      const s = started.get(op.pane);
      if (!s) throw refused('that is not a session started from there, or this tracker has started again since: answer it in its terminal');
      return { op: 'early', pane: op.pane, socket: s.socket, provider: s.provider, ...(op.keys ? { keys: op.keys } : {}) };
    }
    default: throw refused(`${String(op?.op).slice(0, 40)}: not something another machine asks`);
  }
}
