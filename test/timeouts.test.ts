import { describe, expect, it, vi } from 'vitest';
import { OUTBOUND_TIMEOUT_MS } from '../src/timeouts.js';
import { createMetaSender } from '../src/meta/send.js';

describe('reply-time budget', () => {
  it('one outbound call waits at most 8 s (Meta expects an automated reply within 30 s)', () => expect(OUTBOUND_TIMEOUT_MS).toBe(8_000));
  it('the Meta send passes that timeout to fetch', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    const fetchImpl = vi.fn(async () => Response.json({ message_id: 'm1' }));
    const send = createMetaSender({ META_GRAPH_VERSION: 'v27.0', MESSENGER_PAGE_TOKEN: 't' } as any, fetchImpl as any);
    await send('messenger', 'U1', 'hi');
    expect(spy).toHaveBeenCalledWith(8_000);
    spy.mockRestore();
  });
});
