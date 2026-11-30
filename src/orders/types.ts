export type OrderSummary = { orderNumber: string; status: string; statusUpdatedAt: string; eta?: string };

export interface OrderService {
  findByPhone(phone: string): Promise<OrderSummary[]>; // newest first
  findByOrderNumber(num: string): Promise<OrderSummary[]>;
}
