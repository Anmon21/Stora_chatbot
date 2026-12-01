import type { Config } from '../config.js';

export type LlmMessage = { role: 'user' | 'assistant'; content: string };
export type LlmResult = { text: string; model: string; latencyMs: number; inputTokens?: number; outputTokens?: number; thoughtTokens?: number; finishReason?: string };
/** Returns an object (not a bare string, as spec 8.1 sketches) because spec 8.3 needs latency and token counts logged. */
export interface LlmClient { complete(system: string, messages: LlmMessage[]): Promise<LlmResult> }
export type LlmConfig = Pick<Config, 'GEMINI_API_KEY' | 'LLM_MODEL' | 'LLM_THINKING_LEVEL' | 'LLM_TIMEOUT_MS' | 'LLM_MAX_TOKENS'>;

export class LlmHttpError extends Error {
  constructor(readonly status: number) {
    super(`LLM request failed (${status})`); // body is not included: it may echo prompt text
  }
}

type Json = Record<string, any>;

const replyJsonSchema = {
  type: 'object',
  properties: { reply: { type: 'string' }, needs_human: { type: 'boolean' } },
  required: ['reply', 'needs_human'],
};

/**
 * Gemini over plain fetch (no SDK). null = AI disabled (no key or model configured).
 * Request and response shapes follow the generateContent docs (read 2026-12-01); not verified with a live call.
 */
export function createLlmClient(cfg: LlmConfig, fetchImpl: typeof fetch = fetch): LlmClient | null {
  if (!cfg.GEMINI_API_KEY || !cfg.LLM_MODEL) return null;
  return gemini(cfg, cfg.GEMINI_API_KEY, cfg.LLM_MODEL, fetchImpl);
}

/** Gemini turns start with the user and alternate: leading bot turns are dropped, neighbours with the same role are joined. */
export function toContents(messages: LlmMessage[]): Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> {
  const turns: Array<{ role: 'user' | 'model'; text: string }> = [];
  for (const m of messages) {
    const role = m.role === 'user' ? 'user' : 'model';
    const last = turns.at(-1);
    if (last?.role === role) last.text += `\n${m.content}`;
    else if (last || role === 'user') turns.push({ role, text: m.content });
  }
  return turns.map((t) => ({ role: t.role, parts: [{ text: t.text }] }));
}

async function post(fetchImpl: typeof fetch, url: string, headers: Record<string, string>, body: Json, timeoutMs: number): Promise<Json> {
  const res = await fetchImpl(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new LlmHttpError(res.status);
  return (await res.json()) as Json;
}

function gemini(cfg: LlmConfig, key: string, model: string, f: typeof fetch): LlmClient {
  return {
    async complete(system, messages) {
      const t0 = Date.now();
      const j = await post(f, `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { 'x-goog-api-key': key }, {
        systemInstruction: { parts: [{ text: system }] },
        contents: toContents(messages),
        generationConfig: {
          maxOutputTokens: cfg.LLM_MAX_TOKENS,
          thinkingConfig: { thinkingLevel: cfg.LLM_THINKING_LEVEL },
          responseFormat: { text: { mimeType: 'APPLICATION_JSON', schema: replyJsonSchema } },
        },
      }, cfg.LLM_TIMEOUT_MS);
      const candidate = j.candidates?.[0];
      const blocked = j.promptFeedback?.blockReason;
      const finishReason: string | undefined = blocked ? `BLOCKED:${blocked}` : candidate?.finishReason;
      // Anything but a normal stop (cut off, filtered, blocked) may be partial output: return no text so it is never sent.
      const text = finishReason === 'STOP'
        ? ((candidate.content?.parts ?? []) as Json[]).filter((p) => !p.thought).map((p) => p.text ?? '').join('')
        : '';
      const usage = j.usageMetadata;
      return {
        text, model, latencyMs: Date.now() - t0, finishReason,
        inputTokens: usage?.promptTokenCount, outputTokens: usage?.candidatesTokenCount, thoughtTokens: usage?.thoughtsTokenCount,
      };
    },
  };
}
