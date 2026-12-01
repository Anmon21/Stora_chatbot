import { describe, expect, it, vi } from 'vitest';
import { createMetaSender } from '../src/meta/send.js';
import type { Config } from '../src/config.js';

const cfg = {
  META_GRAPH_VERSION: 'v27.0',
  MESSENGER_PAGE_ID: 'PAGE1',
  MESSENGER_PAGE_TOKEN: 'page-token',
  INSTAGRAM_ACCOUNT_ID: 'IG1',
  INSTAGRAM_TOKEN: 'ig-token',
} as unknown as Config;

function okFetch() {
  return vi.fn(async () => new Response(JSON.stringify({ message_id: 'mid.1' }), { status: 200 }));
}

describe('createMetaSender', () => {
  it('sends Instagram via graph.facebook.com (Unified login)', async () => {
    const f = okFetch();
    await createMetaSender(cfg, f as unknown as typeof fetch)('instagram', 'U1', 'hi');
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://graph.facebook.com/v27.0/IG1/messages');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer ig-token');
    expect(JSON.parse(init.body as string)).toEqual({ recipient: { id: 'U1' }, message: { text: 'hi' } });
  });

  it('sends Messenger via the Page id with RESPONSE type', async () => {
    const f = okFetch();
    await createMetaSender(cfg, f as unknown as typeof fetch)('messenger', 'U2', 'hi');
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://graph.facebook.com/v27.0/PAGE1/messages');
    expect(JSON.parse(init.body as string).messaging_type).toBe('RESPONSE');
  });
});

describe('createMetaSender HUMAN_AGENT', () => {
  it('Messenger with humanAgent sends MESSAGE_TAG / HUMAN_AGENT', async () => {
    const f = okFetch();
    await createMetaSender(cfg, f as unknown as typeof fetch)('messenger', 'U1', 'hi', { humanAgent: true });
    const body = JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body).toMatchObject({ messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT', recipient: { id: 'U1' }, message: { text: 'hi' } });
  });
  it('Messenger without humanAgent is still RESPONSE with no tag', async () => {
    const f = okFetch();
    await createMetaSender(cfg, f as unknown as typeof fetch)('messenger', 'U1', 'hi');
    const body = JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.messaging_type).toBe('RESPONSE');
    expect(body.tag).toBeUndefined();
  });
  it('Instagram with humanAgent carries the tag', async () => {
    const f = okFetch();
    await createMetaSender(cfg, f as unknown as typeof fetch)('instagram', 'U1', 'hi', { humanAgent: true });
    const body = JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body).toMatchObject({ messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT' });
  });
  it('tags every part of a split message', async () => {
    const f = okFetch();
    await createMetaSender(cfg, f as unknown as typeof fetch)('messenger', 'U1', 'я'.repeat(800), { humanAgent: true });
    expect(f.mock.calls.length).toBeGreaterThan(1);
    for (const c of f.mock.calls) expect(JSON.parse((c as unknown as [string, RequestInit])[1].body as string).tag).toBe('HUMAN_AGENT');
  });
});
