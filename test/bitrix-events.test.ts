import { describe, expect, it } from 'vitest';
import { extractAgentMessages, parseBitrixBody, tokensMatch } from '../src/bitrix/events.js';

describe('bitrix events', () => {
  it('parses nested form bodies and extracts agent messages', () => {
    const form = 'event=ONIMCONNECTORMESSAGEADD&auth[application_token]=tok&data[CONNECTOR]=c&data[LINE]=1' +
      '&data[MESSAGES][0][im][chat_id]=7&data[MESSAGES][0][im][message_id]=99' +
      '&data[MESSAGES][0][message][text]=hello&data[MESSAGES][0][chat][id]=instagram%3AIG1';
    const body = parseBitrixBody(Buffer.from(form), 'application/x-www-form-urlencoded');
    expect(body.auth.application_token).toBe('tok');
    expect(extractAgentMessages(body)).toEqual([{ bitrixMessageId: 99, bitrixChatId: 7, externalChatId: 'instagram:IG1', text: 'hello' }]);
  });
  it('compares application tokens strictly', () => {
    expect(tokensMatch('abc', 'abc')).toBe(true);
    expect(tokensMatch('abc', 'abd')).toBe(false);
    expect(tokensMatch('abc', 'abcd')).toBe(false);
    expect(tokensMatch(undefined, 'abc')).toBe(false);
    expect(tokensMatch('abc', undefined)).toBe(false);
  });
});
