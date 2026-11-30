import { z } from 'zod';

export type Platform = 'messenger' | 'instagram';

export type InboundEvent = {
  platform: Platform;
  externalUserId: string; // PSID / IGSID
  recipientId: string; // Page ID / IG account ID
  mid: string;
  text: string | null; // null = non-text (attachment, sticker, ...)
  timestamp: number;
};

const messagingItem = z.object({
  sender: z.object({ id: z.string() }),
  recipient: z.object({ id: z.string() }),
  timestamp: z.number().optional(),
  message: z
    .object({
      mid: z.string(),
      text: z.string().optional(),
      is_echo: z.boolean().optional(),
      is_deleted: z.boolean().optional(),
      is_self: z.boolean().optional(),
    })
    .passthrough()
    .optional(),
});

const payload = z.object({
  object: z.string(),
  entry: z.array(z.object({ id: z.string().optional(), messaging: z.array(z.unknown()).optional() }).passthrough()),
});

/**
 * Extracts customer messages from a webhook body. Echoes, deletions, self-messages,
 * and non-message events (reads, deliveries, postbacks) are skipped.
 */
export function parseWebhook(body: unknown): { events: InboundEvent[]; skipped: number } {
  const p = payload.safeParse(body);
  if (!p.success) return { events: [], skipped: 0 };
  const platform: Platform | null =
    p.data.object === 'page' ? 'messenger' : p.data.object === 'instagram' ? 'instagram' : null;
  if (!platform) return { events: [], skipped: 0 };

  const events: InboundEvent[] = [];
  let skipped = 0;
  for (const entry of p.data.entry) {
    for (const raw of entry.messaging ?? []) {
      const m = messagingItem.safeParse(raw);
      if (!m.success || !m.data.message) { skipped++; continue; }
      const { message, sender, recipient, timestamp } = m.data;
      // Echo of our own message: flagged, or sent by the account itself (sender.id == entry.id).
      if (message.is_echo || message.is_deleted || message.is_self || sender.id === entry.id) { skipped++; continue; }
      events.push({
        platform,
        externalUserId: sender.id,
        recipientId: recipient.id,
        mid: message.mid,
        text: message.text && message.text.trim() ? message.text : null,
        timestamp: timestamp ?? Date.now(),
      });
    }
  }
  return { events, skipped };
}
