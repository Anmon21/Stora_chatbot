import type { Config } from '../config.js';

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** True when `now` falls on a working day, from WORK_OPEN (inclusive) to WORK_CLOSE (exclusive) in WORK_TZ. */
export function isWorkingTime(now: Date, cfg: Pick<Config, 'WORK_DAYS' | 'WORK_OPEN' | 'WORK_CLOSE' | 'WORK_TZ'>): boolean {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: cfg.WORK_TZ, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  const day = WEEKDAYS[get('weekday')]!;
  const at = Number(get('hour')) * 60 + Number(get('minute'));
  return cfg.WORK_DAYS.includes(day) && at >= minutes(cfg.WORK_OPEN) && at < minutes(cfg.WORK_CLOSE);
}
