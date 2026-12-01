import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const base = {
  PUBLIC_BASE_URL: 'https://bot.example.com', DATABASE_URL: 'postgres://x', META_APP_SECRET: 's', META_VERIFY_TOKEN: 'v',
  META_GRAPH_VERSION: 'v26.0', BITRIX_CLIENT_ID: 'local.1', BITRIX_CLIENT_SECRET: 's', BITRIX_DOMAIN: 'x.bitrix24.com', BITRIX_LINE_ID: '5',
};
describe('loadConfig', () => {
  it('loads a valid env', () => expect(loadConfig(base).BITRIX_LINE_ID).toBe(5));
  it('fails fast listing missing variables', () => expect(() => loadConfig({})).toThrow(/META_APP_SECRET/));
  it('rejects a malformed Graph version', () => expect(() => loadConfig({ ...base, META_GRAPH_VERSION: '26' })).toThrow(/META_GRAPH_VERSION/));
});

describe('loadConfig Day 3 settings', () => {
  it('applies defaults', () => {
    const c = loadConfig(base);
    expect(c.WORK_DAYS).toEqual([1, 2, 3, 4, 5, 6]);
    expect([c.WORK_OPEN, c.WORK_CLOSE, c.WORK_TZ]).toEqual(['09:00', '18:00', 'Asia/Ulaanbaatar']);
    expect([c.RETURN_TO_BOT_HOURS, c.LLM_TIMEOUT_MS, c.LLM_MAX_TOKENS, c.FAQ_PATH]).toEqual([12, 15000, 300, 'content/faq.md']);
    expect(c.LLM_PROVIDER).toBeUndefined();
  });
  it('rejects an unknown timezone', () => expect(() => loadConfig({ ...base, WORK_TZ: 'Nowhere/Land' })).toThrow(/WORK_TZ/));
  it('rejects an invalid closing time', () => expect(() => loadConfig({ ...base, WORK_CLOSE: '25:00' })).toThrow(/WORK_CLOSE/));
  it('parses a work-day list', () => expect(loadConfig({ ...base, WORK_DAYS: '1,3' }).WORK_DAYS).toEqual([1, 3]));
});

describe('blank optional values (as copied from .env.example)', () => {
  it('treats LLM_PROVIDER= as unset', () => expect(loadConfig({ ...base, LLM_PROVIDER: '' }).LLM_PROVIDER).toBeUndefined());
});
