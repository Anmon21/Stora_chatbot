import type { Config } from '../config.js';

export type LlmMessage = { role: 'user' | 'assistant'; content: string };
export type LlmResult = { text: string; model: string; latencyMs: number; inputTokens?: number; outputTokens?: number };
/** Returns an object (not a bare string, as spec 8.1 sketches) because spec 8.3 needs latency and token counts logged. */
export interface LlmClient { complete(system: string, messages: LlmMessage[]): Promise<LlmResult> }

type Json = Record<string, any>;

/**
 * Two providers over plain fetch (no SDKs). null = AI disabled (no provider, key or model configured).
 * UNVERIFIED against live provider docs/calls this session: request and usage field names follow the providers' published shapes.
 */
export function createLlmClient(cfg: Config, fetchImpl: typeof fetch = fetch): LlmClient | null {
  const model = cfg.LLM_MODEL;
  if (!model) return null;
  if (cfg.LLM_PROVIDER === 'anthropic' && cfg.ANTHROPIC_API_KEY) return anthropic(cfg, cfg.ANTHROPIC_API_KEY, model, fetchImpl);
  if (cfg.LLM_PROVIDER === 'openai' && cfg.OPENAI_API_KEY) return openai(cfg, cfg.OPENAI_API_KEY, model, fetchImpl);
  return null;
}

async function post(fetchImpl: typeof fetch, url: string, headers: Record<string, string>, body: Json, timeoutMs: number): Promise<Json> {
  const res = await fetchImpl(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`LLM request failed (${res.status})`); // body is not included: it may echo prompt text
  return (await res.json()) as Json;
}

function anthropic(cfg: Config, key: string, model: string, f: typeof fetch): LlmClient {
  return {
    async complete(system, messages) {
      const t0 = Date.now();
      const j = await post(f, 'https://api.anthropic.com/v1/messages', { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        { model, max_tokens: cfg.LLM_MAX_TOKENS, system, messages }, cfg.LLM_TIMEOUT_MS);
      const text = (j.content as Json[] | undefined)?.filter((c) => c.type === 'text').map((c) => c.text).join('') ?? '';
      return { text, model, latencyMs: Date.now() - t0, inputTokens: j.usage?.input_tokens, outputTokens: j.usage?.output_tokens };
    },
  };
}

function openai(cfg: Config, key: string, model: string, f: typeof fetch): LlmClient {
  return {
    async complete(system, messages) {
      const t0 = Date.now();
      const j = await post(f, 'https://api.openai.com/v1/chat/completions', { authorization: `Bearer ${key}` },
        { model, max_completion_tokens: cfg.LLM_MAX_TOKENS, messages: [{ role: 'system', content: system }, ...messages] }, cfg.LLM_TIMEOUT_MS);
      const text = j.choices?.[0]?.message?.content ?? '';
      return { text, model, latencyMs: Date.now() - t0, inputTokens: j.usage?.prompt_tokens, outputTokens: j.usage?.completion_tokens };
    },
  };
}
