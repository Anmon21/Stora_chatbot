export type SendWindow = 'standard' | 'human_agent' | 'expired';
const DAY = 24 * 3600_000;

/** Spec 9.3: ≤24h since the customer's last message → normal; ≤7d → HUMAN_AGENT tag; otherwise (or unknown) → do not send. */
export function sendWindow(lastCustomerAt: Date | null, now: Date): SendWindow {
  if (!lastCustomerAt) return 'expired';
  const age = now.getTime() - lastCustomerAt.getTime();
  if (age <= DAY) return 'standard';
  return age <= 7 * DAY ? 'human_agent' : 'expired';
}
