import { describe, expect, it } from 'vitest';
import { isWorkingTime } from '../src/core/hours.js';

const cfg = { WORK_DAYS: [1, 2, 3, 4, 5, 6], WORK_OPEN: '09:00', WORK_CLOSE: '18:00', WORK_TZ: 'Asia/Ulaanbaatar' };
// 2026-12-07 is a Monday; Ulaanbaatar is UTC+8, so 09:00 local = 01:00Z.
describe('isWorkingTime', () => {
  it('is open at the opening minute (inclusive)', () => expect(isWorkingTime(new Date('2026-12-07T01:00:00Z'), cfg)).toBe(true));
  it('is open at 17:59:59 local', () => expect(isWorkingTime(new Date('2026-12-07T09:59:59Z'), cfg)).toBe(true));
  it('is closed at the closing time (exclusive)', () => expect(isWorkingTime(new Date('2026-12-07T10:00:00Z'), cfg)).toBe(false));
  it('is closed before opening', () => expect(isWorkingTime(new Date('2026-12-07T00:59:00Z'), cfg)).toBe(false));
  it('is closed on Sunday', () => expect(isWorkingTime(new Date('2026-12-06T05:00:00Z'), cfg)).toBe(false));
});
