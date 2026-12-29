import http from 'node:http';

/*
 * A stand-in for the model behind Codex, which takes any that speaks OpenAI's
 * Responses API (`model_providers` in its config.toml): enough of it to run the
 * real Codex with no account. It answers "echo: <what you said>", and does what
 * a message beginning with one of these says:
 *
 *   RUN <command>    asks for the command, then answers with what came of it
 *   ASK <command>    the same, asking to leave the sandbox for it
 *   SLOW             takes 20 s to answer
 *   LIMIT            is refused, as past a plan's limit
 */
export async function fakeCodexModel() {
  const asked = [];
  const server = http.createServer(async (req, res) => {
    const parts = [];
    for await (const b of req) parts.push(b);
    let body;
    try { body = JSON.parse(Buffer.concat(parts)); } catch { body = null; }
    if (req.method !== 'POST' || !body?.input) { res.writeHead(404); return res.end('{}'); }
    const last = body.input.at(-1), came = last.type?.endsWith('call_output');
    const said = body.input.filter((i) => i.role === 'user').at(-1)?.content.map((c) => c.text ?? '').join('') ?? '';
    asked.push({ model: body.model, effort: body.reasoning?.effort, said, came: came ? JSON.stringify(last.output) : null });
    if (said === 'LIMIT') {
      res.writeHead(429, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { type: 'usage_limit_reached', message: 'no more', plan_type: 'plus', resets_at: Math.floor(Date.now() / 1000) + 3600 } }));
    }
    if (said === 'SLOW') await new Promise((r) => { const t = setTimeout(r, 20_000); res.on('close', () => { clearTimeout(t); r(); }); });
    const n = asked.length, [, how, cmd] = (!came && said.match(/^(RUN|ASK) (.*)$/s)) || [];
    const text = came ? `it gave ${JSON.stringify(last.output)}` : `echo: ${said}`;
    // Its newer models call every tool from a script of JavaScript.
    const args = { cmd, ...(how === 'ASK' ? { sandbox_permissions: 'require_escalated', justification: 'It needs to.' } : {}) };
    const item = cmd ? { type: 'custom_tool_call', id: `ct_${n}`, call_id: `call_${n}`, namespace: 'functions', name: 'exec', input: `text(JSON.stringify(await tools.exec_command(${JSON.stringify(args)})));` }
      : { type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const say = (type, more) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`);
    say('response.created', { response: { id: `resp_${n}` } });
    say('response.output_item.done', { output_index: 0, item });
    say('response.completed', { response: { id: `resp_${n}`, usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 110 } } });
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { asked, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}
