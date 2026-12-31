import { askHere, inClaude } from './board-client.js';

const USAGE = `claude-tracker fallback                    whether work goes on with another provider, and what has
claude-tracker fallback ask|auto [<project>] --to <provider> --model <model> [--effort <level>] [--wait 60]
                                          once every account of its own is out for longer than --wait minutes:
                                          ask you first, or do it and tell you. With no project, for all of them
claude-tracker fallback off [<project>]   wait for the limit, as when never set
claude-tracker fallback unset <project>   what is set for all of them holds there again
claude-tracker fallback move|wait <id>    answer for one session, or try one that failed again`;

const one = (x) => (x.mode === 'off' ? 'off: it waits for its limit'
  : `${x.mode === 'ask' ? 'asks you, then goes on' : 'goes on by itself'} with ${x.provider} (${x.model}${x.effort ? `, ${x.effort}` : ''}), if the wait is over ${x.waitMin} minutes`);

/** `claude-tracker fallback …`: the owner's to set, as the board is. */
export const runFallback = (rest, flags) => run(rest, flags).catch((err) => { console.error(err.message === USAGE ? USAGE : `✗ ${err.message}`); process.exitCode = 1; });

async function run(rest, flags) {
  const [cmd, name] = rest;
  if (cmd === 'help' || flags.help) return console.log(USAGE);
  const show = ({ settings, moves }) => {
    console.log(`all projects  ${one(settings.overall)}`);
    for (const [p, x] of Object.entries(settings.projects)) console.log(`${p}  ${one(x)}`);
    for (const m of (moves ?? []).slice(0, 10)) console.log(`${m.id}  ${m.status}  ${m.from.tmux ?? m.project}: ${m.from.provider} → ${m.to.provider}${m.why ? ` - ${m.why}` : ''}`);
  };
  if (!cmd) return show(await askHere('owner', 'GET', 'fallback'));
  if (!['ask', 'auto', 'off', 'unset', 'move', 'wait'].includes(cmd)) throw new Error(USAGE);
  if (inClaude() && process.env.FALLBACK_OWNER_ASKED !== '1') throw new Error('only the owner says whether work goes on with another provider. If they asked for this in this conversation: FALLBACK_OWNER_ASKED=1');
  if (cmd === 'move' || cmd === 'wait') {
    if (!name) throw new Error(USAGE);
    const { move: m } = await askHere('owner', 'POST', `fallback/${encodeURIComponent(name)}`, { move: cmd === 'move' });
    return console.log(`${m.from.tmux ?? m.project}: ${m.status}`);
  }
  if (cmd === 'unset' && !name) throw new Error(USAGE);
  return show(await askHere('owner', 'POST', 'fallback', {
    ...(name ? { project: name } : {}), mode: cmd === 'unset' ? null : cmd,
    ...(cmd === 'ask' || cmd === 'auto' ? { provider: flags.to, model: flags.model, ...(flags.effort ? { effort: flags.effort } : {}), ...(flags.wait != null ? { waitMin: Number(flags.wait) } : {}) } : {}),
  }));
}
