import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ensureDataDir } from './paths.js';

/**
 * Which names this tracker answers to. It listens on loopback only, but a page
 * on another site can point its own name at 127.0.0.1 (DNS rebinding) and then
 * read everything here as its own. Such a request still carries that site's
 * name as its Host, so only this machine's loopback names are answered, and
 * those the owner adds, for a proxy put in front of it.
 */
const FILE = path.join(DATA_DIR, 'hosts.json');
const nameOf = (host) => /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::\d+)?$/i.exec(String(host ?? ''))?.[1].toLowerCase() ?? null;

export const isLoopback = (host) => ['127.0.0.1', 'localhost', '[::1]'].includes(nameOf(host));

export function allowedHosts() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')).hosts.filter((h) => typeof h === 'string'); } catch { return []; }
}
export const hostAllowed = (host) => isLoopback(host) || (nameOf(host) !== null && allowedHosts().includes(nameOf(host)));

export function setHost(host, on) {
  const name = nameOf(host);
  if (!name) throw new Error(`${host} is not a host name`);
  const hosts = [...new Set([...allowedHosts().filter((h) => h !== name), ...(on ? [name] : [])])];
  ensureDataDir();
  const tmp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ hosts }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, FILE);
  return hosts;
}
