import type { OrderService } from './types.js';

export class OrderServiceDown extends Error {}

/** 5 s timeout per attempt, 1 retry. Throws OrderServiceDown if both attempts fail. */
export function withTimeoutAndRetry(inner: OrderService, timeoutMs = 5000, retries = 1): OrderService {
  async function run<T>(fn: () => Promise<T>): Promise<T> {
    let last: unknown;
    for (let i = 0; i <= retries; i++) {
      try {
        return await Promise.race([
          fn(),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('order service timeout')), timeoutMs).unref()),
        ]);
      } catch (e) { last = e; }
    }
    throw new OrderServiceDown((last as Error)?.message ?? 'order service failed');
  }
  return {
    findByPhone: (p) => run(() => inner.findByPhone(p)),
    findByOrderNumber: (n) => run(() => inner.findByOrderNumber(n)),
  };
}
