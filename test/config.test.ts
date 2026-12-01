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
    expect([c.RETURN_TO_BOT_HOURS, c.LLM_TIMEOUT_MS, c.LLM_MAX_TOKENS, c.FAQ_PATH]).toEqual([12, 15000, 1024, 'content/faq.md']);
    expect(c.LLM_THINKING_LEVEL).toBe('minimal');
  });
  it('rejects an unknown timezone', () => expect(() => loadConfig({ ...base, WORK_TZ: 'Nowhere/Land' })).toThrow(/WORK_TZ/));
  it('rejects an invalid closing time', () => expect(() => loadConfig({ ...base, WORK_CLOSE: '25:00' })).toThrow(/WORK_CLOSE/));
  it('parses a work-day list', () => expect(loadConfig({ ...base, WORK_DAYS: '1,3' }).WORK_DAYS).toEqual([1, 3]));
});

describe('blank optional values (as copied from .env.example)', () => {
  it('treats LLM_THINKING_LEVEL= as the default', () => expect(loadConfig({ ...base, LLM_THINKING_LEVEL: '' }).LLM_THINKING_LEVEL).toBe('minimal'));
});

describe('loadConfig thinking level', () => {
  it.each(['gemini-3.8-flash', 'gemini-4-test'])('rejects minimal for %s', (model) => {
    expect(() => loadConfig({ ...base, LLM_MODEL: model })).toThrow(/LLM_THINKING_LEVEL/);
  });
  it('accepts low for gemini-3.8-flash', () => expect(loadConfig({ ...base, LLM_MODEL: 'gemini-3.8-flash', LLM_THINKING_LEVEL: 'low' }).LLM_THINKING_LEVEL).toBe('low'));
  it('accepts minimal for other models', () => expect(loadConfig({ ...base, LLM_MODEL: 'test-model' }).LLM_THINKING_LEVEL).toBe('minimal'));
  it('strips a leading models/ so the URL is not doubled', () => {
    expect(loadConfig({ ...base, LLM_MODEL: 'models/test-model' }).LLM_MODEL).toBe('test-model');
  });
  it('checks the thinking level after stripping models/', () => {
    expect(() => loadConfig({ ...base, LLM_MODEL: 'models/gemini-3.8-flash' })).toThrow(/LLM_THINKING_LEVEL/);
  });
  it('rejects an unknown level', () => expect(() => loadConfig({ ...base, LLM_THINKING_LEVEL: 'max' })).toThrow(/LLM_THINKING_LEVEL/));
});

describe('loadConfig ALERT_WEBHOOK_URL', () => {
  it('is optional', () => expect(loadConfig(base).ALERT_WEBHOOK_URL).toBeUndefined());
  it('treats ALERT_WEBHOOK_URL= as unset', () => expect(loadConfig({ ...base, ALERT_WEBHOOK_URL: '' }).ALERT_WEBHOOK_URL).toBeUndefined());
  it('accepts an https URL', () => expect(loadConfig({ ...base, ALERT_WEBHOOK_URL: 'https://hooks.example.com/x' }).ALERT_WEBHOOK_URL).toBe('https://hooks.example.com/x'));
  it.each(['not a url', 'hooks.example.com:443/x'])('rejects %s', (v) => expect(() => loadConfig({ ...base, ALERT_WEBHOOK_URL: v })).toThrow(/ALERT_WEBHOOK_URL/));
});

describe('loadConfig RETENTION_DAYS', () => {
  it('defaults to 90', () => expect(loadConfig(base).RETENTION_DAYS).toBe(90));
  it('treats RETENTION_DAYS= as the default, never 0', () => expect(loadConfig({ ...base, RETENTION_DAYS: '' }).RETENTION_DAYS).toBe(90));
  it('accepts a positive whole number', () => expect(loadConfig({ ...base, RETENTION_DAYS: '30' }).RETENTION_DAYS).toBe(30));
  it.each(['0', '-1', '1.5', ' ', 'ninety'])('rejects "%s"', (v) => expect(() => loadConfig({ ...base, RETENTION_DAYS: v })).toThrow(/RETENTION_DAYS/));
});

describe('loadConfig GEMINI_API_KEY', () => {
  const load = (v: string) => loadConfig({ ...base, GEMINI_API_KEY: v });
  const message = (v: string) => { try { load(v); } catch (e) { return (e as Error).message; } return 'loaded'; };

  it('is optional', () => expect(loadConfig(base).GEMINI_API_KEY).toBeUndefined());
  it.each(['', '   ', '\n'])('treats a blank value %j as unset', (v) => expect(load(v).GEMINI_API_KEY).toBeUndefined());
  it('trims surrounding whitespace and line breaks', () => expect(load('  fake-key-123\r\n').GEMINI_API_KEY).toBe('fake-key-123'));
  it.each(['fake key', 'fake\nkey', 'fake\tkey', 'fake\u0000key', 'fake\u007fkey', '\u0001fakekey'])('rejects %j, naming the variable and never the value', (v) => {
    const m = message(v);
    expect(m).toMatch(/GEMINI_API_KEY/);
    expect(m).not.toMatch(/fake/);
  });
});
