import { describe, expect, it } from 'vitest';
import { buildOrderReply, maskOrderNumber, mergeOrders } from '../src/core/order-reply.js';
import { MockOrderService } from '../src/orders/mock.js';
import { OrderServiceDown, withTimeoutAndRetry } from '../src/orders/resilient.js';
import { createRateLimiter } from '../src/core/rate-limit.js';
import { splitByBytes } from '../src/meta/split.js';

const svc = new MockOrderService();

describe('buildOrderReply', () => {
  it('single order: masked number, status and ETA only', async () => {
    const r = buildOrderReply((await svc.findByPhone('88001122')), '88001122');
    expect(r).toBe('Таны захиалга ••••9999: Хятадын агуулахад.');
  });
  it('includes ETA when present', async () => {
    const o = (await svc.findByPhone('99112233'))[0]!;
    expect(buildOrderReply([o], '99112233')).toContain('Хүргэгдэх хугацаа: 2026-12-02.');
  });
  it('several orders: newest 5 only, each masked', async () => {
    const r = buildOrderReply(await svc.findByPhone('77001122'), '77001122');
    const lines = r.split('\n');
    expect(lines[0]).toBe('Таны сүүлийн 5 захиалга:');
    expect(lines).toHaveLength(6);
    expect(lines.slice(1).every((l) => l.startsWith('••••'))).toBe(true);
  });
  it('not found: masks the query', () => {
    const r = buildOrderReply([], '99112233');
    expect(r).toContain('••••••33');
    expect(r).not.toContain('99112233');
  });
  it('never contains a full order number', async () => {
    const orders = await svc.findByPhone('99112233');
    expect(buildOrderReply(orders, '99112233')).not.toMatch(/SM-/);
  });
  it('masks to the last 4 characters', () => expect(maskOrderNumber('SM-20264821')).toBe('••••4821'));
  it('merges and dedupes, newest first', async () => {
    const a = await svc.findByPhone('99112233');
    expect(mergeOrders(a, [a[1]!]).map((o) => o.orderNumber)).toEqual(['SM-20264821', 'SM-20263177']);
  });
});

describe('withTimeoutAndRetry', () => {
  it('retries once then succeeds', async () => {
    let n = 0;
    const s = withTimeoutAndRetry({ findByPhone: async () => { if (n++ === 0) throw new Error('x'); return []; }, findByOrderNumber: async () => [] }, 50);
    await expect(s.findByPhone('99112233')).resolves.toEqual([]);
    expect(n).toBe(2);
  });
  it('throws OrderServiceDown after the retry fails (timeout)', async () => {
    const hang = () => new Promise<never>(() => {});
    const s = withTimeoutAndRetry({ findByPhone: hang, findByOrderNumber: hang }, 20);
    await expect(s.findByPhone('99112233')).rejects.toBeInstanceOf(OrderServiceDown);
  });
});

describe('rate limiter', () => {
  it('allows 10 per window then blocks, and recovers', () => {
    let t = 0;
    const allow = createRateLimiter(10, 60_000, () => t);
    for (let i = 0; i < 10; i++) expect(allow('k')).toBe(true);
    expect(allow('k')).toBe(false);
    expect(allow('other')).toBe(true);
    t = 61_000;
    expect(allow('k')).toBe(true);
  });
});

describe('splitByBytes', () => {
  it('keeps short text whole', () => expect(splitByBytes('сайн')).toEqual(['сайн']));
  it('splits long Cyrillic text under the byte limit without breaking characters', () => {
    const text = 'Сайн байна уу. '.repeat(120);
    const parts = splitByBytes(text);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(new TextEncoder().encode(p).length).toBeLessThanOrEqual(1000);
    expect(parts.join(' ').replace(/\s+/g, ' ').trim()).toBe(text.trim().replace(/\s+/g, ' '));
  });
});
