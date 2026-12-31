import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

/**
 * A headless Chromium for the tests of the web page, driven over its own
 * protocol so nothing has to be installed for it: CT_TEST_CHROME, or the one
 * Playwright keeps in its cache. Null where there is neither.
 */
export function findChrome() {
  if (process.env.CT_TEST_CHROME) return process.env.CT_TEST_CHROME;
  const cache = [path.join(os.homedir(), '.cache', 'ms-playwright'), path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')].find((d) => fs.existsSync(d));
  if (!cache) return null;
  const all = fs.readdirSync(cache).filter((d) => d.startsWith('chromium_headless_shell-')).sort().reverse();
  for (const d of all) {
    for (const f of fs.readdirSync(path.join(cache, d))) {
      const exe = path.join(cache, d, f, 'chrome-headless-shell');
      if (fs.existsSync(exe)) return exe;
    }
  }
  return null;
}

/** A page: `send` a command, `eval` an expression, `until` one is true, and all it complained of in `problems`. */
export async function openPage(chrome, url, dir) {
  const proc = spawn(chrome, ['--remote-debugging-port=0', `--user-data-dir=${path.join(dir, 'chrome')}`, '--no-sandbox', '--disable-gpu', '--window-size=1200,3000', 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  try { return await pageOf(proc, url); } catch (err) { proc.kill('SIGKILL'); throw err; }
}

async function pageOf(proc, url) {
  const ended = new Promise((r) => proc.once('exit', r));
  const base = await new Promise((resolve, reject) => {
    let said = '';
    proc.stderr.on('data', (b) => { said += b; const m = /ws:\/\/([^/\s]+)\//.exec(said); if (m) resolve(`http://${m[1]}`); });
    proc.once('error', reject);
    proc.once('exit', () => reject(new Error(`the browser ended: ${said}`)));
  });
  const target = (await (await fetch(`${base}/json/list`)).json()).find((t) => t.type === 'page');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let n = 0, gone = false;
  const waiting = new Map(), problems = [];
  // Killed under a test, by a machine out of memory say, it answers nothing more: whoever waits is told.
  ws.onclose = () => { gone = true; for (const w of waiting.values()) w.reject(new Error('the browser went away')); waiting.clear(); };
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); if (m.error) w.reject(new Error(m.error.message)); else w.resolve(m.result); return; }
    if (m.method === 'Runtime.exceptionThrown') problems.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    // A page that asks something waits for the answer.
    if (m.method === 'Page.javascriptDialogOpening') { problems.push(m.params.message); send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {}); }
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') problems.push(`${m.params.entry.text} ${m.params.entry.url ?? ''}`);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') problems.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => { if (gone) return reject(new Error('the browser went away')); waiting.set(++n, { resolve, reject }); ws.send(JSON.stringify({ id: n, method, params })); });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  for (const d of ['Runtime', 'Log', 'Page']) await send(`${d}.enable`);
  await send('Page.navigate', { url });
  return {
    send, eval: evaluate, problems,
    /** Waits in the page for `expression`: looked at again whenever the page draws. */
    until: (expression) => evaluate(`new Promise((ok) => { const look = () => { let v; try { v = ${expression}; } catch { v = null; } if (v) ok(true); else setTimeout(look, 50); }; look(); })`),
    close: () => { ws.close(); proc.kill('SIGKILL'); return ended; },
  };
}
