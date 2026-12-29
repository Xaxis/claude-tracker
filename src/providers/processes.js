import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/** The processes on this machine that may be an agent's session, for the providers to tell theirs among. */

const PROC = () => process.env.CLAUDE_TRACKER_PROC || '/proc';
const MAC = () => (process.env.CLAUDE_TRACKER_PLATFORM || process.platform) === 'darwin';
const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const run = (cmd, args) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 << 20 }); } catch { return null; }
};

// Names a process can go by and still be an agent: the agent's own binary, or the
// interpreter running its script. Anything else is not read any further.
const MAYBE = /^(?:codex|gemini|qwen|\.?opencode|copilot|goosed?$|kimi|node|nodejs|MainThread|bun)/;

/**
 * Every process that might be an agent's, with what tells: name, command line,
 * parent, start, working directory and - on Linux - environment and open files,
 * read only for the ones that turn out to be agents. A Mac's `env` is what ps
 * prints of it, where a value ends at its first space.
 */
export function candidates() {
  const out = [];
  if (MAC()) {
    const text = run('ps', ['-axww', '-o', 'pid=,ppid=,lstart=,comm=,args=']) ?? '';
    for (const line of text.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(\S+)\s+(.*)$/.exec(line);
      if (!m) continue;
      const comm = path.basename(m[4]).slice(0, 40);
      if (!MAYBE.test(comm)) continue;
      const pid = Number(m[1]);
      out.push({ pid, ppid: Number(m[2]), comm, argv: m[5].split(' ').filter(Boolean), startMs: Date.parse(m[3]) || null,
        cwd: () => /^n(.+)$/m.exec(run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']) ?? '')?.[1] ?? null,
        env: () => Object.fromEntries([...(run('ps', ['eww', '-o', 'command=', '-p', String(pid)]) ?? '').matchAll(/(?:^|\s)([A-Za-z_]\w*)=(\S*)/g)].map((e) => [e[1], e[2]])),
        files: () => (run('lsof', ['-p', String(pid), '-Fn']) ?? '').split('\n').filter((l) => l.startsWith('n/')).map((l) => l.slice(1)) });
    }
    return out;
  }
  let pids = [];
  try { pids = fs.readdirSync(PROC()).filter((n) => /^\d+$/.test(n)); } catch { return out; }
  const boot = bootMs();
  const uid = process.getuid?.();
  for (const n of pids) {
    const stat = readText(`${PROC()}/${n}/stat`);
    if (!stat) continue;
    const close = stat.lastIndexOf(')');
    const comm = stat.slice(stat.indexOf('(') + 1, close);
    if (!MAYBE.test(comm)) continue;
    const r = stat.slice(close + 2).split(' ');
    if (r[0] === 'Z' || r[0] === 'X') continue;
    const pid = Number(n);
    try { if (uid != null && fs.statSync(`${PROC()}/${n}`).uid !== uid) continue; } catch { continue; }
    const argv = (readText(`${PROC()}/${n}/cmdline`) ?? '').split('\0').filter(Boolean);
    out.push({
      pid, ppid: Number(r[1]), comm, argv, startMs: boot != null ? boot + (Number(r[19]) / 100) * 1000 : null,
      cwd: () => { try { return fs.readlinkSync(`${PROC()}/${n}/cwd`); } catch { return null; } },
      env: () => Object.fromEntries((readText(`${PROC()}/${n}/environ`) ?? '').split('\0').filter(Boolean)
        .map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)])),
      files: () => {
        let fds = [];
        try { fds = fs.readdirSync(`${PROC()}/${n}/fd`); } catch { return []; }
        return fds.map((fd) => { try { return fs.readlinkSync(`${PROC()}/${n}/fd/${fd}`); } catch { return null; } }).filter(Boolean);
      },
    });
  }
  return out;
}

let bootAt;
function bootMs() {
  if (bootAt !== undefined) return bootAt;
  const up = Number((readText(`${PROC()}/uptime`) ?? '').split(' ')[0]);
  bootAt = Number.isFinite(up) && up > 0 ? Date.now() - up * 1000 : null;
  return bootAt;
}
