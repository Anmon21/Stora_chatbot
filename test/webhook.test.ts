import { describe, expect, it } from 'vitest';
import { parseWebhook } from '../src/meta/webhook.js';

const wrap = (object: string, messaging: unknown[]) => ({ object, entry: [{ id: 'P1', time: 1, messaging }] });

describe('parseWebhook', () => {
  it('parses a Messenger text message', () => {
    const { events } = parseWebhook(wrap('page', [{ sender: { id: 'U1' }, recipient: { id: 'P1' }, timestamp: 5, message: { mid: 'm1', text: 'сайн уу' } }]));
    expect(events).toEqual([{ platform: 'messenger', externalUserId: 'U1', recipientId: 'P1', mid: 'm1', text: 'сайн уу', timestamp: 5 }]);
  });
  it('parses an Instagram message', () => {
    const { events } = parseWebhook(wrap('instagram', [{ sender: { id: 'IG1' }, recipient: { id: 'A1' }, message: { mid: 'm2', text: 'hi' } }]));
    expect(events[0]?.platform).toBe('instagram');
  });
  it('marks attachments without text as non-text', () => {
    const { events } = parseWebhook(wrap('page', [{ sender: { id: 'U1' }, recipient: { id: 'P1' }, message: { mid: 'm3', attachments: [{ type: 'image' }] } }]));
    expect(events[0]?.text).toBeNull();
  });
  it.each(['audio', 'video', 'file', 'fallback'])('marks a %s attachment as non-text', (type) => {
    const { events } = parseWebhook(wrap('page', [{ sender: { id: 'U1' }, recipient: { id: 'P1' }, message: { mid: `m-${type}`, attachments: [{ type }] } }]));
    expect(events).toHaveLength(1);
    expect(events[0]?.text).toBeNull();
  });
  it('treats a whitespace-only text with a sticker as non-text', () => {
    const { events } = parseWebhook(wrap('page', [{ sender: { id: 'U1' }, recipient: { id: 'P1' }, message: { mid: 'ms', text: '  ', sticker_id: 369239263222822 } }]));
    expect(events[0]?.text).toBeNull();
  });
  it('keeps the text of a message that also has an attachment', () => {
    const { events } = parseWebhook(wrap('page', [{ sender: { id: 'U1' }, recipient: { id: 'P1' }, message: { mid: 'mc', text: 'энэ юу вэ', attachments: [{ type: 'image' }] } }]));
    expect(events[0]?.text).toBe('энэ юу вэ');
  });
  it('skips echoes, deletions and non-message events', () => {
    const { events, skipped } = parseWebhook(wrap('page', [
      { sender: { id: 'P1' }, recipient: { id: 'U1' }, message: { mid: 'm4', text: 'x', is_echo: true } },
      { sender: { id: 'U1' }, recipient: { id: 'P1' }, message: { mid: 'm5', is_deleted: true } },
      { sender: { id: 'U1' }, recipient: { id: 'P1' }, read: { watermark: 1 } },
    ]));
    expect(events).toHaveLength(0);
    expect(skipped).toBe(3);
  });
  it('skips messages sent by the account itself even without is_echo', () => {
    const { events } = parseWebhook(wrap('instagram', [{ sender: { id: 'P1' }, recipient: { id: 'IG1' }, message: { mid: 'm6', text: 'x' } }]));
    expect(events).toHaveLength(0);
  });
  it('ignores unknown objects and garbage', () => {
    expect(parseWebhook({ object: 'whatsapp', entry: [] }).events).toEqual([]);
    expect(parseWebhook('nope').events).toEqual([]);
  });
});
