import { z } from 'zod';
import type { HistoryRow } from '../db/queries.js';
import type { LlmClient, LlmMessage } from './client.js';
import { buildSystemPrompt, redactForLlm } from './prompt.js';

const replySchema = z.object({ reply: z.string().trim().min(1), needs_human: z.boolean() });
export type LlmReply = z.infer<typeof replySchema>;

/** Validates raw model output. null = unusable (never send it to a customer). Accepts JSON inside a ``` fence. */
export function parseLlmReply(raw: string): LlmReply | null {
  const body = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let json: unknown;
  try { json = JSON.parse(body); } catch { return null; }
  const r = replySchema.safeParse(json);
  return r.success ? r.data : null;
}

export type AiOutcome =
  | { kind: 'reply'; reply: string; meta: Record<string, unknown> }
  | { kind: 'handoff'; reason: 'needs_human' | 'invalid' | 'error'; meta: Record<string, unknown> };

/** Asks the model with the last 6 history rows as context. Any failure becomes a handoff outcome. */
export async function askAi(llm: LlmClient, faq: string, history: HistoryRow[], text: string, orderRegex?: RegExp): Promise<AiOutcome> {
  const messages: LlmMessage[] = history
    .filter((h): h is HistoryRow & { text: string } => h.text !== null)
    .slice(-6)
    .map((h) => ({ role: h.sender === 'customer' ? 'user' : 'assistant', content: redactForLlm(h.text, orderRegex) }));
  messages.push({ role: 'user', content: redactForLlm(text, orderRegex) });
  try {
    const res = await llm.complete(buildSystemPrompt(faq), messages);
    const meta = {
      model: res.model, latencyMs: res.latencyMs, finishReason: res.finishReason,
      inputTokens: res.inputTokens, outputTokens: res.outputTokens, thoughtTokens: res.thoughtTokens,
    };
    const parsed = parseLlmReply(res.text);
    if (!parsed) return { kind: 'handoff', reason: 'invalid', meta };
    if (parsed.needs_human) return { kind: 'handoff', reason: 'needs_human', meta };
    return { kind: 'reply', reply: parsed.reply, meta };
  } catch (e) {
    return { kind: 'handoff', reason: 'error', meta: { error: (e as Error).message } };
  }
}
