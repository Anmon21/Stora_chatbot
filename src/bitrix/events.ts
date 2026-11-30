import { timingSafeEqual } from 'node:crypto';
import qs from 'qs';

/** Bitrix24 sends events as form-urlencoded with nested keys (auth[application_token]=...) or JSON. */
export function parseBitrixBody(raw: Buffer, contentType: string | undefined): Record<string, any> {
  const text = raw.toString('utf8');
  if (contentType?.includes('application/json')) return JSON.parse(text);
  return qs.parse(text, { depth: 6, arrayLimit: 1000 }) as Record<string, any>;
}

export function tokensMatch(expected: string | undefined, given: unknown): boolean {
  if (!expected || typeof given !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type AgentMessage = {
  bitrixMessageId: number;
  bitrixChatId: number;
  externalChatId: string;
  text: string;
};

/** Extracts agent messages from an ONIMCONNECTORMESSAGEADD event body. */
export function extractAgentMessages(body: Record<string, any>): AgentMessage[] {
  const raw = body.data?.MESSAGES;
  const list: any[] = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? Object.values(raw) : [];
  const out: AgentMessage[] = [];
  for (const m of list) {
    const messageId = Number(m?.im?.message_id);
    const chatId = Number(m?.im?.chat_id);
    const ext = m?.chat?.id;
    const text = m?.message?.text;
    if (!Number.isFinite(messageId) || typeof ext !== 'string' || typeof text !== 'string') continue;
    out.push({ bitrixMessageId: messageId, bitrixChatId: chatId, externalChatId: ext, text });
  }
  return out;
}
