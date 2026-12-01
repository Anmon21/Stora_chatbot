import { describe, expect, it } from 'vitest';
import { extractAgentMessages, parseBitrixBody, tokensMatch, extractFinishedChats } from '../src/bitrix/events.js';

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

describe('extractFinishedChats (OnImConnectorDialogFinish)', () => {
  const ev = (over: Record<string, any> = {}) => ({
    event: 'ONIMCONNECTORDIALOGFINISH',
    data: { CONNECTOR: 'stora_chatbot', LINE: '5', DATA: [{
      connector: { connector_id: 'stora_chatbot', line_id: 5, chat_id: 'instagram:1234567890', user_id: 0 },
      session: { id: 3282, closed: 'Y', parent_id: 0, close_term: 10 },
      chat: { id: 'instagram:1234567890' }, user: { id: 0 }, ...over,
    }] },
  });
  it('returns the external chat id of a closed dialog', () => expect(extractFinishedChats(ev(), 'stora_chatbot')).toEqual(['instagram:1234567890']));
  it('ignores another connector', () => expect(extractFinishedChats(ev({ connector: { connector_id: 'other', chat_id: 'x:1' } }), 'stora_chatbot')).toEqual([]));
  it('ignores a session that is not closed yet', () => expect(extractFinishedChats(ev({ session: { closed: 'N', close_term: 10 } }), 'stora_chatbot')).toEqual([]));
  it('accepts the form-encoded object shape (DATA keyed by index)', () => {
    const b = ev(); (b.data as any).DATA = { 0: (b.data.DATA as any)[0] };
    expect(extractFinishedChats(b, 'stora_chatbot')).toEqual(['instagram:1234567890']);
  });
  it('returns [] for malformed bodies', () => { expect(extractFinishedChats({}, 'c')).toEqual([]); expect(extractFinishedChats({ data: { DATA: 5 } }, 'c')).toEqual([]); });
});
