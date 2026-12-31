import crypto from 'node:crypto';

/**
 * The tracker showing who it is before a key is sent to it. With the tracker
 * stopped, anyone on the machine can take its port, and a client that sent its
 * key there would hand it over. So it is asked something first that only what
 * can read this user's server.json can answer. The port is in the answer: one
 * passed on from the real tracker, on another, does not fit.
 */
export const prove = (token, port, nonce) => crypto.createHmac('sha256', token).update(`claude-tracker proof\n${port}\n${nonce}\n`).digest('hex');

/** Throws unless what listens on the port in `server` (server.json) is that tracker. One of before this said nothing of proof there, and is not asked. */
export async function checkServer({ port, token, proof }) {
  if (!proof) return;
  const nonce = crypto.randomBytes(32).toString('hex');
  const r = await fetch(`http://127.0.0.1:${port}/api/proof?nonce=${nonce}`, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
  const said = Buffer.from(String((await r.json().catch(() => null))?.proof ?? '')), want = Buffer.from(prove(token, port, nonce));
  if (said.length !== want.length || !crypto.timingSafeEqual(said, want)) throw new Error(`what listens on port ${port} is not the tracker: no key was sent to it`);
}
