import { describe, expect, it, vi } from 'vitest';
import { createLlmClient, type LlmClient, type LlmMessage } from '../src/llm/client.js';
import { buildSystemPrompt, redactForLlm } from '../src/llm/prompt.js';
import { askAi, parseLlmReply } from '../src/llm/answer.js';
import type { Config } from '../src/config.js';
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
  const base = { LLM_TIMEOUT_MS: 1000, LLM_MAX_TOKENS: 300, LLM_MODEL: 'test-model' } as unknown as Config;
  it('returns null when no provider, key or model is configured', () => {
    expect(createLlmClient(base)).toBeNull();
    expect(createLlmClient({ ...base, LLM_PROVIDER: 'anthropic' } as Config)).toBeNull();
    expect(createLlmClient({ ...base, LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'k', LLM_MODEL: undefined } as Config)).toBeNull();
  });
  it('maps an Anthropic response', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 3, output_tokens: 4 } }), { status: 200 }));
    const c = createLlmClient({ ...base, LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k' } as Config, f as unknown as typeof fetch)!;
    const r = await c.complete('sys', [{ role: 'user', content: 'q' }]);
    expect(r).toMatchObject({ text: 'hi', model: 'test-model', inputTokens: 3, outputTokens: 4 });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(JSON.parse(init.body as string)).toMatchObject({ model: 'test-model', max_tokens: 300, system: 'sys' });
  });
  it('maps an OpenAI response', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'yo' } }], usage: { prompt_tokens: 1, completion_tokens: 2 } }), { status: 200 }));
    const c = createLlmClient({ ...base, LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'k' } as Config, f as unknown as typeof fetch)!;
    expect(await c.complete('sys', [{ role: 'user', content: 'q' }])).toMatchObject({ text: 'yo', inputTokens: 1, outputTokens: 2 });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect(JSON.parse(init.body as string).messages[0]).toEqual({ role: 'system', content: 'sys' });
  });
  it('throws on an HTTP error', async () => {
    const f = vi.fn(async () => new Response('{}', { status: 500 }));
    const c = createLlmClient({ ...base, LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'k' } as Config, f as unknown as typeof fetch)!;
    await expect(c.complete('s', [])).rejects.toThrow(/500/);
  });
});
