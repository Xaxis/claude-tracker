/**
 * List API prices for other agents' models, in USD per million tokens - what
 * the same calls would cost on the provider's API. As with Claude's, it is not
 * the bill: on a subscription it is a common unit, which makes a session's
 * spend comparable whoever served it.
 *
 * in = prompt tokens read fresh, cached = read from the prompt cache,
 * write = written to it (only where billed apart), out = output, reasoning
 * included. `long` = the rates for a whole call whose prompt is over `over`
 * tokens, or a list of such tiers, lowest first. Most specific first. `window`
 * is the model's context window, for the context bar of a running session
 * whose agent does not report one.
 *
 * Sources, as fetched on 2026-12-02 to 12-04: OpenAI's pricing page (Standard
 * tier; cache writes at the 30-minute rate); Google's Gemini API pricing;
 * Alibaba Model Studio's international prices, a cache hit at the implicit
 * 20%; for Kimi, an aggregator's table (Moonshot's own page names the K3 ids but
 * did not render its prices).
 */
import { modelInfo, PRICING_ID } from '../pricing.js';

const M = 1_000_000;

/** OpenAI's long-context rates: twice the input, one and a half times the output, past 272K. */
const gpt = (match, name, i, cached, write, out, window = 400_000) => ({
  match, name, in: i, cached, ...(write != null ? { write } : {}), out, window,
  long: { over: 272_000, in: i * 2, cached: cached * 2, ...(write != null ? { write: write * 2 } : {}), out: out * 1.5 },
});

/** Alibaba's prompt-size tiers, each [over, in, out], with a cache hit at a fifth of the input. */
const tiers = (list) => list.map(([over, i, out]) => ({ over, in: i, cached: i / 5, out }));

const MODELS = {
  codex: [
    gpt(/^gpt-6\.2-astra/, 'GPT-6.2 Astra', 8, 0.4, 10, 40),
    gpt(/^gpt-6\.2-sol/, 'GPT-6.2 Sol', 2, 0.1, 2.5, 10),
    gpt(/^gpt-6\.1-terra/, 'GPT-6.1 Terra', 1, 0.05, 1.25, 5),
    gpt(/^gpt-6\.1-sol/, 'GPT-6.1 Sol', 2, 0.1, 2.5, 10),
    gpt(/^gpt-6-astra/, 'GPT-6 Astra', 10, 1, 12.5, 50),
    gpt(/^gpt-6-sol/, 'GPT-6 Sol', 2, 0.2, 2.5, 10),
    gpt(/^gpt-6-luna/, 'GPT-6 Luna', 0.1, 0.01, 0.125, 0.5),
    gpt(/^gpt-5\.6-sol/, 'GPT-5.6 Sol', 5, 0.5, 6.25, 30),
    gpt(/^gpt-5\.6-terra/, 'GPT-5.6 Terra', 2, 0.2, 2.5, 12),
    gpt(/^gpt-5\.6-luna/, 'GPT-5.6 Luna', 0.2, 0.02, 0.25, 1.2),
    gpt(/^gpt-5\.5/, 'GPT-5.5', 5, 0.5, null, 30),
    { match: /^gpt-5\.4-mini/, name: 'GPT-5.4 mini', in: 0.75, cached: 0.075, out: 4.5, window: 400_000 },
    { match: /^gpt-5\.4-nano/, name: 'GPT-5.4 nano', in: 0.2, cached: 0.02, out: 1.25, window: 400_000 },
    gpt(/^gpt-5\.4/, 'GPT-5.4', 2.5, 0.25, null, 15),
    { match: /^gpt-5\.3-codex/, name: 'GPT-5.3 Codex', in: 1.75, cached: 0.175, out: 14, window: 400_000 },
    { match: /^gpt-5\.2/, name: 'GPT-5.2', in: 1.75, cached: 0.175, out: 14, window: 400_000 },
    { match: /^gpt-5\.1-codex-mini|^gpt-5-codex-mini|^gpt-5-mini/, name: 'GPT-5 mini', in: 0.25, cached: 0.025, out: 2, window: 400_000 },
    { match: /^gpt-5-nano/, name: 'GPT-5 nano', in: 0.05, cached: 0.005, out: 0.4, window: 400_000 },
    { match: /^gpt-5/, name: 'GPT-5', in: 1.25, cached: 0.125, out: 10, window: 400_000 },
    { match: /^codex-mini/, name: 'codex-mini', in: 1.5, cached: 0.375, out: 6, window: 200_000 },
    { match: /^o4-mini/, name: 'o4-mini', in: 1.1, cached: 0.275, out: 4.4, window: 200_000 },
    { match: /^o3/, name: 'o3', in: 2, cached: 0.5, out: 8, window: 200_000 },
    { match: /^gpt-4\.1/, name: 'GPT-4.1', in: 2, cached: 0.5, out: 8, window: 1_047_576 },
  ],
  gemini: [
    { match: /^gemini-3(?:\.\d+)?-pro/, name: 'Gemini 3 Pro', in: 2, cached: 0.2, out: 12, window: 1_048_576,
      long: { over: 200_000, in: 4, cached: 0.4, out: 18 } },
    { match: /^gemini-3\.[5-9]-flash-lite/, name: 'Gemini 3.5 Flash-Lite', in: 0.3, cached: 0.03, out: 2.5, window: 1_048_576 },
    { match: /^gemini-3(?:\.\d+)?-flash-lite/, name: 'Gemini 3.1 Flash-Lite', in: 0.25, cached: 0.025, out: 1.5, window: 1_048_576 },
    { match: /^gemini-3\.[6-9]-flash/, name: 'Gemini 3.8 Flash', in: 0.75, cached: 0.075, out: 3.75, window: 1_048_576 },
    { match: /^gemini-3\.5-flash/, name: 'Gemini 3.5 Flash', in: 1.5, cached: 0.15, out: 9, window: 1_048_576 },
    { match: /^gemini-3(?:\.\d+)?-flash/, name: 'Gemini 3 Flash', in: 0.5, cached: 0.05, out: 3, window: 1_048_576 },
    { match: /^gemini-2\.5-pro/, name: 'Gemini 2.5 Pro', in: 1.25, cached: 0.125, out: 10, window: 1_048_576,
      long: { over: 200_000, in: 2.5, cached: 0.25, out: 15 } },
    { match: /^gemini-2\.5-flash-lite/, name: 'Gemini 2.5 Flash-Lite', in: 0.1, cached: 0.01, out: 0.4, window: 1_048_576 },
    { match: /^gemini-2\.5-flash/, name: 'Gemini 2.5 Flash', in: 0.3, cached: 0.03, out: 2.5, window: 1_048_576 },
    { match: /^gemini-2\.0-flash-lite/, name: 'Gemini 2.0 Flash-Lite', in: 0.075, cached: 0.019, out: 0.3, window: 1_048_576 },
    { match: /^gemini-2\.0-flash/, name: 'Gemini 2.0 Flash', in: 0.1, cached: 0.025, out: 0.4, window: 1_048_576 },
  ],
  qwen: [
    { match: /^qwen3\.8-max/, name: 'Qwen3.8 Max', in: 2, cached: 0.4, out: 6, window: 1_000_000 },
    // coder-model is Qwen OAuth's name for 3.7 Max: free while it lasted, priced here as the API would.
    { match: /^qwen3\.7-max|^coder-model/, name: 'Qwen3.7 Max', in: 2.5, cached: 0.5, out: 7.5, window: 1_000_000 },
    { match: /^qwen3\.7-plus/, name: 'Qwen3.7 Plus', in: 0.4, cached: 0.08, out: 1.6, window: 1_000_000,
      long: tiers([[256_000, 1.2, 4.8]]) },
    { match: /^qwen3\.6-plus/, name: 'Qwen3.6 Plus', in: 0.5, cached: 0.1, out: 3, window: 1_000_000,
      long: tiers([[256_000, 2, 6]]) },
    { match: /^qwen3\.5-plus/, name: 'Qwen3.5 Plus', in: 0.4, cached: 0.08, out: 2.4, window: 1_000_000,
      long: tiers([[256_000, 0.5, 3]]) },
    { match: /^qwen3-coder-flash/, name: 'Qwen3 Coder Flash', in: 0.3, cached: 0.06, out: 1.5, window: 1_000_000,
      long: tiers([[32_000, 0.5, 2.5], [128_000, 0.8, 4], [256_000, 1.6, 9.6]]) },
    // Retired 2026-10-10; its last list price, for sessions from before.
    { match: /^qwen3-coder-plus|^qwen3-coder/, name: 'Qwen3 Coder Plus', in: 1, cached: 0.2, out: 5, window: 1_000_000,
      long: tiers([[32_000, 1.8, 9], [128_000, 3, 15], [256_000, 6, 60]]) },
  ],
  kimi: [
    { match: /^kimi-k3\.1/, name: 'Kimi K3.1 Pro', in: 2, cached: 0.2, out: 10, window: 1_048_576 },
    { match: /^kimi-k3/, name: 'Kimi K3', in: 3, cached: 0.3, out: 15, window: 1_048_576 },
    { match: /^kimi-k2\.7/, name: 'Kimi K2.7 Code', in: 0.95, cached: 0.19, out: 4, window: 262_144 },
    { match: /^kimi-k2\.6/, name: 'Kimi K2.6', in: 0.95, cached: 0.16, out: 4, window: 262_144 },
    { match: /^kimi-k2\.5/, name: 'Kimi K2.5', in: 0.6, cached: 0.15, out: 3, window: 262_144 },
    { match: /^kimi-k2.*turbo/, name: 'Kimi K2 Turbo', in: 1.15, cached: 0.15, out: 8, window: 262_144 },
    { match: /^kimi-k2/, name: 'Kimi K2', in: 0.6, cached: 0.15, out: 2.5, window: 262_144 },
  ],
};

// Agents that serve any vendor's models (opencode, Copilot CLI, Goose) look in every table, in this order.
const ANY = [...MODELS.codex, ...MODELS.gemini, ...MODELS.qwen, ...MODELS.kimi];

// A model the table does not know is priced as its agent's flagship, so it is never free.
const FALLBACK = { codex: MODELS.codex.find((m) => m.name === 'GPT-6.2 Sol'), gemini: MODELS.gemini.find((m) => m.name === 'Gemini 2.5 Pro'),
  qwen: MODELS.qwen.find((m) => m.name === 'Qwen3.7 Max'), kimi: MODELS.kimi[0] };

/**
 * Claude's own models, served through another agent, at Claude's prices (pricing.js).
 * Some agents name them with dots - claude-sonnet-4.5 - where Anthropic uses dashes.
 */
const claudeId = (bare) => (/^claude-/.test(bare) ? bare.replace(/(\d)\.(\d)/g, '$1-$2') : null);
function claudeRates(id) {
  const i = modelInfo(id);
  return { name: i.name, in: i.base, cached: i.cr, write: i.base * 1.25, out: i.out, window: 200_000,
    long: i.long ? { over: i.long.over, in: i.long.base, cached: i.long.cr, write: i.long.base * 1.25, out: i.long.out } : null };
}

const memo = new Map();

/** The rates for one provider's model id; `known` false when it fell back. */
export function agentModelInfo(provider, model) {
  const key = `${provider}|${model}`;
  if (memo.has(key)) return memo.get(key);
  const bare = String(model ?? '').replace(/^models\//, '').replace(/^[a-z0-9-]+\//, '').toLowerCase();
  let info;
  const claude = claudeId(bare);
  if (claude && modelInfo(claude).known) info = { ...claudeRates(claude), known: true };
  else {
    const hit = (MODELS[provider] ?? []).find((m) => m.match.test(bare)) ?? ANY.find((m) => m.match.test(bare));
    info = hit ? { ...hit, known: true } : { ...(FALLBACK[provider] ?? FALLBACK.codex), name: null, known: false };
  }
  memo.set(key, info);
  return info;
}

/**
 * A model's name for people: the release its id names ("gemini-3.1-pro-preview"
 * is Gemini 3.1 Pro, "gpt-5.2-codex" GPT-5.2 Codex), else the table's, else the id.
 */
export function agentModelLabel(provider, model) {
  const bare = String(model ?? '').replace(/^models\//, '').replace(/^[a-z0-9-]+\//, '').toLowerCase();
  const g = /^gemini-(\d+(?:\.\d+)?)-(pro|flash-lite|flash)\b/.exec(bare);
  if (g) return `Gemini ${g[1]} ${g[2] === 'pro' ? 'Pro' : g[2] === 'flash' ? 'Flash' : 'Flash-Lite'}`;
  // gpt-6.2-sol is GPT-6.2 Sol, gpt-5.1-codex-max GPT-5.1 Codex Max; OpenAI keeps mini and nano small.
  const o = /^gpt-(\d+(?:\.\d+)?[a-z]?)((?:-[a-z]+)*)/.exec(bare);
  if (o) return `GPT-${o[1]}${o[2].split('-').filter(Boolean).map((w) => ` ${/^(?:mini|nano)$/.test(w) ? w : w[0].toUpperCase() + w.slice(1)}`).join('')}`;
  const i = agentModelInfo(provider, model);
  return i.known ? i.name : String(model ?? 'unknown');
}

/** The context window a model holds, for its sessions' context bars. */
export function agentContextWindow(provider, model) {
  return agentModelInfo(provider, model).window ?? 200_000;
}

/**
 * What one call would cost on the provider's API. `t` is a row of
 * agent_calls, or anything with the same token fields.
 */
export function agentCost(provider, model, t) {
  const info = agentModelInfo(provider, model);
  const input = t.input_tokens ?? 0, cached = t.cached_tokens ?? 0, write = t.cache_write ?? 0;
  const out = (t.output_tokens ?? 0) + (t.reasoning_tokens ?? 0);
  const prompt = input + cached + write;
  const r = [info.long ?? []].flat().filter((t) => prompt > t.over).pop() ?? info;
  return (input * r.in + cached * r.cached + write * (r.write ?? r.in) + out * r.out) / M;
}

/** Changes whenever any rate here does: calls priced by another table are priced again (agents.js). */
export const AGENT_PRICING_ID = JSON.stringify([PRICING_ID, ...Object.entries(MODELS).map(([p, ms]) => [p, ms.map((m) => [m.match.source, m.in, m.cached, m.out, m.write ?? null, m.long ?? null])])]);
