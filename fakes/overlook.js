import crypto from 'node:crypto';
import http from 'node:http';
import { canonical, keyIdOf, letters } from '../src/signed.js';

/**
 * A stand-in for Overlook's machine calls (its docs/machines.md), for one
 * workspace, with browsers that sign. It does as the contract says unless a test
 * has it lie: `lie(name, answer, req)` may change or replace what is about to be
 * answered, { status, body, headers, after } or { raw }.
 */
export function fakeBrowser(label = 'Chrome on Linux', person = 'pat@example.com') {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = privateKey.export({ format: 'jwk' });
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url');
  const id = keyIdOf(publicKey);
  return { id, publicKey, label, person, letters: letters(id), sign: (text) => crypto.sign('sha256', Buffer.from(text), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url') };
}

export async function fakeOverlook({ port = 0 } = {}) {
  const o = {
    workspace: { id: crypto.randomUUID(), name: 'Acme' }, browsers: [], request: null, machine: null, token: null,
    asked: [], states: [], told: null, answers: [], queue: [], jobs: [], ended: [], watching: { wall: false, watched: [], focused: [], panels: false },
    folders: [], cursors: { board: null, outcomes: null }, board: [], outcomes: [], nudge: null, everySeconds: 30, limits: { sessions: 100, bodyKb: 1024, perMinute: 6000 }, lie: null,
    /** Everything a machine has said, by part, as the last time it said it. */
    now: {},
    approve(by = o.browsers[0], over = {}) {
      const r = o.request;
      r.signed = canonical({ type: 'overlook.link', v: 1, machine: r.id, workspace: o.workspace.id, key: by.id, code: r.code, claim: r.claim, machineKey: r.machineKey, ...over });
      r.signature = by.sign(r.signed);
      r.by = by;
    },
    /** A command as `by` signs it, on its way; `over` changes what is signed. */
    send(action, { args = {}, session = null, by = o.browsers[0], over = {}, item = {} } = {}) {
      const c = { type: 'overlook.command', v: 1, id: crypto.randomUUID(), machine: o.machine, workspace: o.workspace.id, key: by.id, session, action, args, nonce: crypto.randomBytes(16).toString('base64url'), expiresAt: Date.now() + 120_000, ...over };
      const signed = canonical(c);
      const it = { id: c.id, signed, signature: by.sign(signed), ...item };
      o.queue.push(it);
      return it;
    },
    answerTo: (it) => o.answers.find((a) => a.id === it.id) ?? null,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };

  function answer(name, req, body) {
    const no = (status, error, message = error) => ({ status, body: { error, message } });
    const holds = o.token && req.headers.authorization === `Bearer ${o.token}`;
    switch (name) {
      case 'POST /link':
        if (!o.browsers.some((b) => b.id === body.key)) return no(404, 'unknown_browser');
        o.request = { ...body, id: crypto.randomUUID(), code: 'BKTR-WQZM' };
        return { status: 201, body: { v: 1, id: o.request.id, code: o.request.code, expiresAt: Date.now() + 600_000, everySeconds: 0.1 } };
      case 'POST /link/claim': {
        const r = o.request;
        if (body.id !== r.id || crypto.createHash('sha256').update(body.secret).digest('hex') !== r.claim) return no(404, 'not_found');
        if (r.claimed) return no(410, 'used');
        if (r.refused) return no(410, 'refused', 'It was refused in Overlook.');
        if (!r.signed) return { status: 202, body: { v: 1, status: 'waiting', problem: r.problem ?? null } };
        r.claimed = true;
        o.machine = r.id;
        o.token = `ovm_${crypto.randomBytes(32).toString('base64url')}`;
        return { status: 200, body: { v: 1, status: 'connected', token: o.token, machine: { id: r.id, name: r.name }, workspace: o.workspace, approvedBy: r.by.person, key: { id: r.by.id, publicKey: r.by.publicKey, label: r.by.label }, signed: r.signed, signature: r.signature, limits: o.limits } };
      }
      case 'POST /state': {
        if (!holds) return no(401, 'ended', 'This machine was disconnected in Overlook.');
        o.states.push(body);
        Object.assign(o.now, body);
        for (const [what, list] of [['board', 'entries'], ['outcomes', 'outcomes']]) if (body[what]) { o[what].push(...body[what][list]); o.cursors = { ...o.cursors, [what]: body[what].next }; }
        return { status: 200, body: { v: 1, dropped: [], forget: (body.keys ?? []).map((k) => k.id).filter((id) => !o.browsers.some((b) => b.id === id)), cursors: o.cursors, limits: o.limits, notice: null } };
      }
      case 'GET /work':
        if (!holds) return no(401, 'ended', 'This machine was disconnected in Overlook.');
        return { status: 200, body: { v: 1, now: Date.now(), machine: { id: o.machine, name: 'x' }, commands: o.queue.slice(0, 20), jobs: o.jobs, watching: o.watching, cursors: o.cursors, folders: o.folders,
          browsers: { waiting: o.browsers.filter((b) => !(o.now.keys ?? []).some((k) => k.id === b.id)).map(({ id, publicKey, label, person }) => ({ id, publicKey, label, person })), ended: o.ended }, everySeconds: o.everySeconds, nudge: o.nudge, limits: o.limits, notice: null } };
      case 'POST /unlink':
        if (!holds) return no(401, 'ended');
        o.token = null;
        return { status: 200, body: { v: 1, ended: true } };
      default: {
        if (!holds) return no(401, 'ended');
        const id = decodeURIComponent(name.replace('POST /work/', ''));
        if (o.answers.some((a) => a.id === id)) return no(409, 'answered');
        o.answers.push({ id, ...body });
        o.queue = o.queue.filter((c) => c?.id !== id);
        o.jobs = o.jobs.filter((j) => j.id !== id);
        return { status: 200, body: { v: 1 } };
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const b of req) text += b;
    const name = `${req.method} ${req.url.replace('/api/machine/v1', '')}`;
    const body = text ? JSON.parse(text) : null;
    o.asked.push({ name, body, authorization: req.headers.authorization ?? null });
    let a = answer(name, req, body);
    a = (await o.lie?.(name, a, req)) ?? a;
    if (a.after) await new Promise((r) => setTimeout(r, a.after));
    res.writeHead(a.status, { 'content-type': 'application/json', ...a.headers });
    if (a.stream) a.stream(res); else res.end(a.raw ?? JSON.stringify(a.body));
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  o.server = server;
  o.url = `http://127.0.0.1:${server.address().port}`;
  return o;
}
