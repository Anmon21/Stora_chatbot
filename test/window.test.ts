import { describe, expect, it } from 'vitest';
import { sendWindow } from '../src/meta/window.js';

const now = new Date('2026-12-10T12:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms);
const H = 3600_000, D = 24 * H;
describe('sendWindow', () => {
  it('23h59m → standard', () => expect(sendWindow(ago(24 * H - 60_000), now)).toBe('standard'));
  it('exactly 24h → standard', () => expect(sendWindow(ago(24 * H), now)).toBe('standard'));
  it('24h01m → human_agent', () => expect(sendWindow(ago(24 * H + 60_000), now)).toBe('human_agent'));
  it('exactly 7d → human_agent', () => expect(sendWindow(ago(7 * D), now)).toBe('human_agent'));
  it('7d01m → expired', () => expect(sendWindow(ago(7 * D + 60_000), now)).toBe('expired'));
  it('null → expired (never send untagged)', () => expect(sendWindow(null, now)).toBe('expired'));
});
