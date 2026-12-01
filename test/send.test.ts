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
