import { describe, expect, it, vi } from 'vitest';
import { createAlerter, type AlertKind } from '../src/core/alerts.js';
import type { Logger } from '../src/logger.js';

const URL_ = 'https://hooks.example.com/services/fictional-hook-secret';
const KINDS: AlertKind[] = ['processing_failed', 'webhook_error', 'bitrix_refresh_failed', 'order_service_down', 'agent_delivery_failed'];
const settle = () => new Promise((r) => setImmediate(r));

function fakeLog() {
  const lines: Array<{ level: string; args: unknown[] }> = [];
  const at = (level: string) => (...args: unknown[]) => { lines.push({ level, args }); };
  return { lines, log: { info: at('info'), warn: at('warn'), error: at('error') } as unknown as Logger };
}
const ok = () => vi.fn(async (_u: unknown, _i?: RequestInit) => new Response('ok', { status: 200 }));

describe('createAlerter', () => {
  it('posts {"text": "[stora-chatbot] …"} with a signal', async () => {
    const fetchImpl = ok();
    createAlerter({ url: URL_, log: fakeLog().log, fetchImpl })('processing_failed');
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [u, init] = fetchImpl.mock.calls[0]!;
    expect(u).toBe(URL_);
    expect(init!.method).toBe('POST');
    expect(init!.headers).toEqual({ 'content-type': 'application/json' });
    expect(init!.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(String(init!.body));
    expect(Object.keys(body)).toEqual(['text']);
    expect(body.text).toMatch(/^\[stora-chatbot\] \S/);
  });

  it('has one distinct fixed sentence per kind', async () => {
    const fetchImpl = ok();
    const alert = createAlerter({ url: URL_, log: fakeLog().log, fetchImpl });
    for (const k of KINDS) alert(k);
    await settle();
    const texts = fetchImpl.mock.calls.map((c) => JSON.parse(String(c[1]!.body)).text as string);
    expect(new Set(texts).size).toBe(KINDS.length);
    for (const t of texts) expect(t).toMatch(/^\[stora-chatbot\] .+\.$/);
  });

  it('no url: no request, logs a warning', async () => {
    const fetchImpl = ok();
    const { log, lines } = fakeLog();
    createAlerter({ log, fetchImpl })('webhook_error');
    await settle();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.level).toBe('warn');
    expect(JSON.stringify(lines[0]!.args)).toContain('webhook_error');
  });

  it('one alert per kind per 15 minutes; a different kind still sends', async () => {
    const fetchImpl = ok();
    let t = 1_000_000;
    const alert = createAlerter({ url: URL_, log: fakeLog().log, fetchImpl, now: () => t });
    alert('processing_failed');
    alert('processing_failed');
    await settle();
    t += 15 * 60_000 - 1;
    alert('processing_failed');
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    alert('order_service_down');
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    t += 1;
    alert('processing_failed');
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('returns immediately when fetch hangs, and sends no second request meanwhile', () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}));
    const alert = createAlerter({ url: URL_, log: fakeLog().log, fetchImpl });
    expect(alert('processing_failed')).toBeUndefined();
    alert('processing_failed');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('a hanging send is aborted after the timeout and clears the cooldown', async () => {
    const fetchImpl = vi.fn((_u: unknown, init?: RequestInit) =>
      new Promise<Response>((_res, rej) => init!.signal!.addEventListener('abort', () => rej(init!.signal!.reason))));
    const { log, lines } = fakeLog();
    const alert = createAlerter({ url: URL_, log, fetchImpl, timeoutMs: 10 });
    alert('processing_failed');
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    alert('processing_failed');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(lines).toHaveLength(2));
  });

  it.each<[string, () => Promise<Response>]>([
    ['rejected', async () => { throw new TypeError(`fetch failed for ${URL_}`, { cause: new Error(URL_) }); }],
    ['synchronously throwing', () => { throw new TypeError(`Failed to parse URL from ${URL_}`); }],
    ['non-2xx', async () => new Response(`no route for ${URL_}`, { status: 500 })],
  ])('a %s send never throws, clears the cooldown, and does not log the URL', async (_n, impl) => {
    const fetchImpl = vi.fn(impl);
    const { log, lines } = fakeLog();
    const alert = createAlerter({ url: URL_, log, fetchImpl, now: () => 5 });
    expect(() => alert('agent_delivery_failed')).not.toThrow();
    await settle();
    alert('agent_delivery_failed');
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(lines.map((l) => l.level)).toEqual(['error', 'error']);
    expect(JSON.stringify(lines)).not.toContain('fictional-hook-secret');
    expect(JSON.stringify(lines)).not.toContain('hooks.example.com');
  });
});
