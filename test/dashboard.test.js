import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { findChrome, openPage } from '../fakes/browser.js';

/* The web page in a real browser, on a real tracker whose transcripts name a model with markup in it. */

const CLI = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'cli.js');
const chrome = findChrome();
const skip = !chrome && 'needs a headless Chromium: CT_TEST_CHROME';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-page-'));
const PORT = 27969, url = `http://127.0.0.1:${PORT}/`;
const home = path.join(root, 'home'), prof = path.join(home, '.claude'), data = path.join(home, 'data');
const MODEL = '<img src=x onerror=window.ran=1><script>window.ran=1</script>';
const sessionId = 'aaaaaaaa-1111-2222-3333-444444444444';
fs.mkdirSync(path.join(prof, 'projects', '-work-app'), { recursive: true });
fs.mkdirSync(path.join(prof, 'sessions'), { recursive: true });
fs.writeFileSync(path.join(prof, 'settings.json'), '{}');
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'aaaaaaaa-0000-0000-0000-000000000001', emailAddress: 'a@example.com' } }));
fs.writeFileSync(path.join(prof, 'projects', '-work-app', `${sessionId}.jsonl`), ['claude-sonnet-4-5', MODEL].map((model, i) => JSON.stringify({
  type: 'assistant', timestamp: new Date(Date.now() - 60e3 * (i + 1)).toISOString(), sessionId, cwd: '/work/app', uuid: `u${i}`,
  message: { id: `m${i}`, model, usage: { input_tokens: 1e6, output_tokens: 1e6 } } })).join('\n') + '\n');
const env = { ...process.env, NO_COLOR: '1' };
for (const k of Object.keys(env)) if (/^(CLAUDE|OVERLOOK|TMUX|BOX)/.test(k)) delete env[k];
Object.assign(env, { HOME: home, CLAUDE_TRACKER_DIR: data, CLAUDE_TRACKER_NOTIFY: '0', TMUX_TMPDIR: root, BOX_GPU_DIR: path.join(home, 'gpu'), BOX_HEAVY_DIR: path.join(home, 'heavy'),
  BOX_GPU_STATE: path.join(home, 'gs'), BOX_PRIORITY_FILE: path.join(home, 'priority.json'), BOX_HEAVY_SLICE: '' });

let proc, page;
test.before(async () => {
  if (skip) return;
  proc = spawn(process.execPath, [CLI, 'serve', '--no-tui', '--port', String(PORT)], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    let out = '';
    proc.stdout.on('data', (b) => { out += b; if (out.includes('watching for new usage')) resolve(); });
    proc.once('exit', () => reject(new Error(`it ended before serving: ${out}`)));
  });
  page = await openPage(chrome, url, root);
});
test.after(async () => {
  await page?.close();
  if (proc && proc.exitCode === null) await new Promise((r) => { proc.once('exit', r); proc.kill(); });
  fs.rmSync(root, { recursive: true, force: true });
});

/** Every bar and segment hovered: what each tooltip says. */
const hover = `[...document.querySelectorAll('.hit, #chart rect, #windows rect, #cores-bar span')].map((n) => {
  n.dispatchEvent(new MouseEvent('mousemove', { clientX: 50, clientY: 50, bubbles: true }));
  const t = document.querySelector('#tooltip');
  return { text: t.textContent, odd: [...t.querySelectorAll('*')].filter((x) => !['DIV', 'SPAN'].includes(x.tagName)).length };
})`;

test('the page works under its policy, and markup in a model\'s name is only text', { skip, timeout: 120_000 }, async () => {
  const csp = (await fetch(url)).headers.get('content-security-policy');
  assert.match(csp, /default-src 'none'.*script-src 'self'(;|$)/);
  await page.until('document.querySelector("#live-state").classList.contains("is-live") || /live/i.test(document.querySelector("#live-label").textContent)');
  await page.until('document.querySelectorAll(".hit").length > 0');
  const tips = await page.eval(hover);
  assert.ok(tips.some((t) => t.text.includes(MODEL)), `its name is shown as it is: ${JSON.stringify(tips.slice(-3))}`);
  assert.ok(tips.some((t) => t.text.includes('At API prices')));
  assert.equal(tips.reduce((n, t) => n + t.odd, 0), 0, 'no element of it');
  // Everything that only shows something else, pressed.
  await page.eval('for (const b of document.querySelectorAll("button")) if (!b.closest("#machine, #storage") && !b.disabled) b.click()');
  await page.until('document.querySelectorAll(".hit").length > 0');
  // One of its own round trips later, anything it made would have run.
  await page.eval('fetch("/x").then(() => new Promise((r) => setTimeout(r)))').catch(() => {});
  assert.equal(await page.eval('window.ran ?? null'), null);
  if (process.env.CT_SHOT) fs.writeFileSync(process.env.CT_SHOT, Buffer.from((await page.send('Page.captureScreenshot')).data, 'base64'));
  assert.deepEqual(page.problems.filter((p) => !p.includes(`${url}x`)), [], 'nothing refused or thrown');
});

test('the page can still write, and goes on after the tracker has started again', { skip, timeout: 120_000 }, async () => {
  assert.match(await page.eval('document.querySelector("meta[name=tracker-token]").content'), /^[0-9a-f]{64}$/);
  // As a page left open over a restart has it.
  await page.eval('document.querySelector("meta[name=tracker-token]").content = "0".repeat(64)');
  // In one go: the page draws its accounts again whenever something changes, and a field half filled in goes with that.
  await page.eval(`(() => {
    const button = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Set plan price');
    const at = button.parentElement;
    button.click();
    const field = at.querySelector('input.plan-input');
    field.value = '42';
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  })()`);
  await page.until('/\\$42/.test(document.querySelector("main").textContent)');
});

test('a script put in the page does not run', { skip, timeout: 120_000 }, async () => {
  await page.eval('document.body.insertAdjacentHTML("beforeend", "<img id=bad src=data:, onerror=window.ran=1>"); new Promise((r) => { document.querySelector("#bad").addEventListener("error", r); })');
  assert.equal(await page.eval('window.ran ?? null'), null);
});

test('a browser that goes away fails what waits on it, rather than holding the suite', { skip, timeout: 60_000 }, async () => {
  const waiting = assert.rejects(page.until('false'), /went away/);
  await page.send('Browser.close').catch(() => {});
  await waiting;
  await page.close();
});
