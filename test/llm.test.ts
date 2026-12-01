import { describe, expect, it, vi } from 'vitest';
import { createLlmClient, LlmHttpError, type LlmClient, type LlmConfig, type LlmMessage } from '../src/llm/client.js';
import { buildSystemPrompt, redactForLlm } from '../src/llm/prompt.js';
import { askAi, parseLlmReply } from '../src/llm/answer.js';
import type { HistoryRow } from '../src/db/queries.js';

const fake = (text: string | Error) => {
  const calls: Array<{ system: string; messages: LlmMessage[] }> = [];
  const client: LlmClient = {
    async complete(system, messages) {
      calls.push({ system, messages });
      if (text instanceof Error) throw text;
      return { text, model: 'm1', latencyMs: 12, inputTokens: 5, outputTokens: 7 };
    },
  };
  return { client, calls };
};
const ok = '{"reply":"Сайн байна уу","needs_human":false}';

describe('parseLlmReply', () => {
  it('parses valid JSON', () => expect(parseLlmReply(ok)).toEqual({ reply: 'Сайн байна уу', needs_human: false }));
  it('accepts JSON in a code fence', () => expect(parseLlmReply('```json\n' + ok + '\n```')).toEqual({ reply: 'Сайн байна уу', needs_human: false }));
  it('ignores extra keys', () => expect(parseLlmReply('{"reply":"a","needs_human":false,"foo":1}')).toEqual({ reply: 'a', needs_human: false }));
  it('rejects an empty reply', () => expect(parseLlmReply('{"reply":"  ","needs_human":false}')).toBeNull());
  it('rejects non-JSON', () => expect(parseLlmReply('not json')).toBeNull());
  it('rejects a missing needs_human', () => expect(parseLlmReply('{"reply":"a"}')).toBeNull());
});

describe('prompt', () => {
  it('embeds the FAQ in <faq> tags', () => {
    const p = buildSystemPrompt('FAQ TEXT');
    expect(p).toContain('<faq>\nFAQ TEXT\n</faq>');
    expect(p).not.toContain('{{FAQ}}');
  });
  it.each(['утас 99 11 22 33', '9911 22 33', '99-11-22-33', '9911.2233', '９９１１２２３３', '+976 99 11 22 33'])('masks the oddly formatted phone %s', (t) => {
    expect(redactForLlm(t)).not.toMatch(/[\d０-９]/);
  });
  it('keeps ordinary short numbers such as quantities', () => expect(redactForLlm('2 ширхэг 15 мянга')).toBe('2 ширхэг 15 мянга'));
  it('masks phone numbers, order numbers and other long digit runs', () => {
    const out = redactForLlm('утас 99112233, захиалга SM-20264821, карт 1234567890', /SM-\d{8}/);
    expect(out).not.toMatch(/99112233|20264821|1234567890/);
  });
});

describe('askAi', () => {
  it('returns the reply with meta when the model does not need a human', async () => {
    const { client } = fake(ok);
    const r = await askAi(client, 'faq', [], 'Сайн уу');
    expect(r).toMatchObject({ kind: 'reply', reply: 'Сайн байна уу', meta: { model: 'm1', latencyMs: 12, inputTokens: 5, outputTokens: 7 } });
  });
  it('hands off, without returning the reply, when needs_human is true', async () => {
    const r = await askAi(fake('{"reply":"x","needs_human":true}').client, 'faq', [], 'q');
    expect(r).toMatchObject({ kind: 'handoff', reason: 'needs_human' });
    expect(JSON.stringify(r)).not.toContain('"reply"');
  });
  it('hands off on invalid output', async () => expect(await askAi(fake('oops').client, 'faq', [], 'q')).toMatchObject({ kind: 'handoff', reason: 'invalid' }));
  it('hands off when the client throws', async () => expect(await askAi(fake(new Error('timeout')).client, 'faq', [], 'q')).toMatchObject({ kind: 'handoff', reason: 'error' }));
  it('meta includes thoughtTokens and finishReason', async () => {
    const client: LlmClient = { async complete() { return { text: '', model: 'm1', latencyMs: 1, thoughtTokens: 6, finishReason: 'MAX_TOKENS' }; } };
    expect(await askAi(client, 'faq', [], 'q')).toMatchObject({ kind: 'handoff', reason: 'invalid', meta: { thoughtTokens: 6, finishReason: 'MAX_TOKENS' } });
  });
  it('sends at most the last 6 history rows plus the current message, with mapped roles', async () => {
    const { client, calls } = fake(ok);
    const hist: HistoryRow[] = Array.from({ length: 9 }, (_, n) => ({ direction: n % 2 ? 'out' : 'in', sender: n % 2 ? 'bot' : 'customer', text: `m${n}` }));
    await askAi(client, 'faq', hist, 'now');
    const m = calls[0]!.messages;
    expect(m).toHaveLength(7);
    expect(m[0]).toEqual({ role: 'assistant', content: 'm3' });
    expect(m[6]).toEqual({ role: 'user', content: 'now' });
  });
  it('never sends an earlier phone number from the history to the model', async () => {
    const { client, calls } = fake(ok);
    await askAi(client, 'faq', [{ direction: 'in', sender: 'customer', text: 'утас 99112233' }], 'хаяг?');
    expect(JSON.stringify(calls[0]!.messages)).not.toContain('99112233');
  });
});

describe('createLlmClient', () => {
  const base: LlmConfig = { GEMINI_API_KEY: 'k', LLM_MODEL: 'test-model', LLM_THINKING_LEVEL: 'minimal', LLM_TIMEOUT_MS: 1000, LLM_MAX_TOKENS: 1024 };
  const respond = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));
  const client = (f: ReturnType<typeof respond>) => createLlmClient(base, f as unknown as typeof fetch)!;
  const sent = (f: ReturnType<typeof respond>) => {
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    return { url, init, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) };
  };
  const candidate = (finishReason: string, parts: unknown[]) => ({ candidates: [{ content: { role: 'model', parts }, finishReason }] });

  it('returns null without a key or a model', () => {
    expect(createLlmClient({ ...base, GEMINI_API_KEY: undefined })).toBeNull();
    expect(createLlmClient({ ...base, GEMINI_API_KEY: '' })).toBeNull();
    expect(createLlmClient({ ...base, LLM_MODEL: undefined })).toBeNull();
    expect(createLlmClient({ ...base, LLM_MODEL: '' })).toBeNull();
  });
  it('sends the generateContent request', async () => {
    const f = respond(candidate('STOP', [{ text: ok }]));
    await client(f).complete('sys', [{ role: 'user', content: 'q' }]);
    const { url, init, headers, body } = sent(f);
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent');
    expect(url).not.toContain('k=');
    expect(init.method).toBe('POST');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(headers).toEqual({ 'content-type': 'application/json', 'x-goog-api-key': 'k' });
    expect(body).toEqual({
      systemInstruction: { parts: [{ text: 'sys' }] },
      contents: [{ role: 'user', parts: [{ text: 'q' }] }],
      generationConfig: {
        maxOutputTokens: 1024,
        thinkingConfig: { thinkingLevel: 'minimal' },
        responseFormat: { text: { mimeType: 'APPLICATION_JSON', schema: { type: 'object', properties: { reply: { type: 'string' }, needs_human: { type: 'boolean' } }, required: ['reply', 'needs_human'] } } },
      },
    });
  });
  it('maps text and usage, skipping thought parts', async () => {
    const f = respond({
      ...candidate('STOP', [{ text: 'thinking...', thought: true }, { text: 'hel' }, { text: 'lo' }]),
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, thoughtsTokenCount: 6 },
    });
    expect(await client(f).complete('sys', [{ role: 'user', content: 'q' }])).toEqual({
      text: 'hello', model: 'test-model', latencyMs: expect.any(Number), inputTokens: 3, outputTokens: 4, thoughtTokens: 6, finishReason: 'STOP',
    });
  });
  it('merges consecutive turns and starts with user', async () => {
    const f = respond(candidate('STOP', [{ text: ok }]));
    const turn = (role: LlmMessage['role'], content: string): LlmMessage => ({ role, content });
    await client(f).complete('sys', [turn('assistant', 'a'), turn('user', 'b'), turn('user', 'c'), turn('assistant', 'd'), turn('assistant', 'e'), turn('user', 'f')]);
    expect(sent(f).body.contents).toEqual([
      { role: 'user', parts: [{ text: 'b\nc' }] },
      { role: 'model', parts: [{ text: 'd\ne' }] },
      { role: 'user', parts: [{ text: 'f' }] },
    ]);
  });
  it('returns empty text for any finish reason but STOP', async () => {
    const f = respond({ ...candidate('MAX_TOKENS', [{ text: ok }]), usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, thoughtsTokenCount: 6 } });
    expect(await client(f).complete('sys', [{ role: 'user', content: 'q' }])).toMatchObject({ text: '', finishReason: 'MAX_TOKENS', inputTokens: 3, outputTokens: 4, thoughtTokens: 6 });
  });
  it('returns empty text for a blocked prompt', async () => {
    const f = respond({ promptFeedback: { blockReason: 'SAFETY' } });
    expect(await client(f).complete('sys', [{ role: 'user', content: 'q' }])).toMatchObject({ text: '', finishReason: 'BLOCKED:SAFETY' });
  });
  it('throws LlmHttpError with the status on 429', async () => {
    const f = respond({ error: { message: 'echoed prompt text' } }, 429);
    const err = await client(f).complete('sys', [{ role: 'user', content: 'q' }]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmHttpError);
    expect(err).toMatchObject({ status: 429, message: 'LLM request failed (429)' });
  });
});
