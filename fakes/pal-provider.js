import fs from 'node:fs';
import path from 'node:path';
import { DRIVEN } from '../src/providers/index.js';

/*
 * How Pal (pal.js) is driven: a `session` as src/providers/index.js asks for
 * one, and added to the list there when this is loaded, as with
 * `node --import fakes/pal-provider.js bin/cli.js serve`. It has no accounts,
 * no permission modes and none of the commands but the one that quits it, and it
 * says every model it takes.
 */
const HOME = process.env.PAL_HOME;
const STATUS = { thinking: 'busy', asking: 'waiting', ready: 'idle' };
const record = (e) => ({ at: e.t * 1000, uuid: null });

function running() {
  const out = new Map();
  let names = [];
  try { names = fs.readdirSync(path.join(HOME, 'running')).filter((n) => n.endsWith('.txt')); } catch { /* none yet */ }
  for (const n of names) {
    let lines;
    try { lines = fs.readFileSync(path.join(HOME, 'running', n), 'utf8').split('\n'); } catch { continue; }
    const [sessionId, pid, state, at, pane, cwd] = lines;
    try { process.kill(Number(pid), 0); } catch { continue; }
    out.set(Number(pid), {
      sessionId, pid: Number(pid), cwd, name: null, profile: null, status: STATUS[state], waitingFor: state === 'asking' ? 'an answer' : null,
      statusAt: Number(at), startedAt: null, version: null, pane: pane || null, home: null,
    });
  }
  return out;
}

const choices = (screen) => [...(screen.match(/^\[a\].*$/m)?.[0] ?? '').matchAll(/\[(\w)\] ([^[]+)/g)].map((m) => ({ label: m[2].trim(), keys: [m[1]] }));

DRIVEN.push({
  id: 'pal', label: 'Pal', vendor: 'no one',
  session: {
    who: 'Pal', program: 'pal',
    running, headless: () => false,
    transcript({ sessionId }) { const f = path.join(HOME, 'talks', `${sessionId}.ndjson`); return fs.existsSync(f) ? f : null; },
    read(e, state) {
      if (e.who === 'me') { state.turnTools = 0; state.tools = []; return [{ kind: 'prompt', text: e.what, ...record(e) }]; }
      if (e.who === 'stopped') { state.tools = []; return [{ kind: 'note', text: 'interrupted', ...record(e) }]; }
      if (e.who === 'tool') {
        state.lastTool = { verb: 'ran', what: e.what, note: null };
        state.tools.push(state.lastTool);
        state.turnTools++;
        return [];
      }
      if (e.who === 'out') { const did = state.tools; state.tools = []; return [{ kind: 'text', text: e.what, tools: did, failure: { kind: 'used up' }, ...record(e) }]; }
      const tools = state.tools;
      state.tools = [];
      state.said = e.what;
      return [{ kind: 'text', text: e.what, tools, ...record(e) }];
    },
    before() { /* it says no title, and its folder is where it runs */ },
    when: (e) => e.t * 1000,
    turnLine: (buf, from, end, all) => all || buf.toString('utf8', from, end).includes('"who":"me"'),
    options: choices,
    dialog(screen) { const q = screen.match(/^PAL ASKS: (.*)$/m); return q && { title: q[1], body: [] }; },
    inputBox(raw) {
      const lines = raw.split('\n').filter((l) => l.startsWith('|'));
      return lines.length ? { text: lines.map((l) => l.slice(2)).join('\n').trimEnd() } : null;
    },
    clearKeys: ['C-w'],
    interruptKeys: ['ctrl-g'],
    choices: async () => ({ models: [{ id: 'small', label: 'Pal Small' }, { id: 'large', label: 'Pal Large' }], modelsComplete: true, efforts: ['little', 'great'] }),
    start({ model, effort, skipPermissions }) {
      if (skipPermissions) throw new Error('Pal always asks');
      return `${process.env.PAL_LAUNCH}${model ? ` -m ${model}` : ''}${effort ? ` --care ${effort}` : ''}`;
    },
    limited: (f) => f.kind === 'used up',
    command: (name) => (name === 'exit' ? ':quit' : null),
  },
});
