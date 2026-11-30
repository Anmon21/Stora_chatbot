import type { OrderService, OrderSummary } from './types.js';

// Fictional data only.
const BY_PHONE: Record<string, OrderSummary[]> = {
  '99112233': [
    { orderNumber: 'SM-20264821', status: 'Монголд ирсэн', statusUpdatedAt: '2026-11-28T10:00:00+08:00', eta: '2026-12-02' },
    { orderNumber: 'SM-20263177', status: 'Хүргэгдсэн', statusUpdatedAt: '2026-11-20T15:30:00+08:00' },
  ],
  '88001122': [{ orderNumber: 'SM-20269999', status: 'Хятадын агуулахад', statusUpdatedAt: '2026-11-29T09:00:00+08:00' }],
  '77001122': [1, 2, 3, 4, 5, 6, 7].map((n) => ({
    orderNumber: `SM-2026${5000 + n}`, status: 'Замд яваа', statusUpdatedAt: `2026-11-${10 + n}T09:00:00+08:00`,
  })).reverse(),
};
const BY_NUMBER: Record<string, OrderSummary> = Object.fromEntries(
  Object.values(BY_PHONE).flat().map((o) => [o.orderNumber, o]),
);

export class MockOrderService implements OrderService {
  async findByPhone(phone: string) { return BY_PHONE[phone] ?? []; }
  async findByOrderNumber(num: string) { const o = BY_NUMBER[num.toUpperCase()]; return o ? [o] : []; }
}
