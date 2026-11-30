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
