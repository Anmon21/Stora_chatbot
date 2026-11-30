import type { OrderSummary } from '../orders/types.js';
import { T, fill } from './templates.js';

export const MAX_ORDERS = 5;

/** Show only the last 4 characters of an order number: ••••4821. */
export const maskOrderNumber = (n: string) => `••••${n.slice(-4)}`;
/** Show only the last 2 digits of a phone number. */
export const maskQuery = (q: string) => `••••••${q.slice(-2)}`;

/**
 * Builds the reply from orders (newest first). Status and ETA only: never address, name, items, price or pickup code.
 * Unknown raw status codes are shown as-is (mapping table is TODO(team)).
 */
export function buildOrderReply(orders: OrderSummary[], query: string): string {
  if (orders.length === 0) return fill(T.ORDER_NOT_FOUND, { masked_query: maskQuery(query) });
  if (orders.length === 1) {
    const o = orders[0]!;
    return fill(T.ORDER_SINGLE, { order: maskOrderNumber(o.orderNumber), status: o.status }) + (o.eta ? fill(T.ORDER_ETA, { eta: o.eta }) : '');
  }
  const shown = orders.slice(0, MAX_ORDERS);
  const lines = shown.map((o) => `${maskOrderNumber(o.orderNumber)} — ${o.status}${o.eta ? ` (${o.eta})` : ''}`);
  return [fill(T.ORDER_MULTIPLE, { n: shown.length }), ...lines].join('\n');
}

/** Merge results for an ambiguous identifier, dedupe by order number, newest first. */
export function mergeOrders(...lists: OrderSummary[][]): OrderSummary[] {
  const seen = new Map<string, OrderSummary>();
  for (const o of lists.flat()) seen.set(o.orderNumber, o);
  return [...seen.values()].sort((a, b) => b.statusUpdatedAt.localeCompare(a.statusUpdatedAt));
}
