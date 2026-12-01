import { describe, expect, it } from 'vitest';
import { handoffNotice } from '../src/core/templates.js';

const cfg = { WORK_DAYS: [1, 2, 3, 4, 5, 6], WORK_OPEN: '09:00', WORK_CLOSE: '18:00', WORK_TZ: 'Asia/Ulaanbaatar' };
describe('handoffNotice', () => {
  it('is HANDOFF_OPEN during working hours', () => expect(handoffNotice(cfg, new Date('2026-12-07T02:00:00Z'))).toBe('Таныг ажилтантай холбож байна. Түр хүлээнэ үү.'));
  it('names the opening time outside working hours', () => expect(handoffNotice(cfg, new Date('2026-12-06T02:00:00Z'))).toBe('Манай ажилтнууд 09:00 цагаас хариулна. Таны мессежийг хүлээн авлаа.'));
});
