import type { Config } from '../config.js';
import { isWorkingTime } from './hours.js';

/** All customer-facing Mongolian text lives here so non-developers can edit it. */
export const T = {
  ORDER_SINGLE: 'Таны захиалга {order}: {status}.',
  ORDER_ETA: ' Хүргэгдэх хугацаа: {eta}.',
  ORDER_MULTIPLE: 'Таны сүүлийн {n} захиалга:',
  ORDER_NOT_FOUND: 'Уучлаарай, {masked_query} дугаараар захиалга олдсонгүй. Дугаараа шалгаад дахин илгээнэ үү. Ажилтантай холбогдох бол «ажилтан» гэж бичээрэй.',
  ORDER_SERVICE_DOWN: 'Захиалгын мэдээллийг одоо шалгах боломжгүй байна. Таныг ажилтантай холбож байна.',
  HANDOFF_OPEN: 'Таныг ажилтантай холбож байна. Түр хүлээнэ үү.',
  HANDOFF_CLOSED_HOURS: 'Манай ажилтнууд {open_time} цагаас хариулна. Таны мессежийг хүлээн авлаа.',
  NON_TEXT: 'Одоогоор зөвхөн текст мессеж уншиж чадна. Асуултаа текстээр бичнэ үү.',
  WELCOME: 'Сайн байна уу! Би Stora.mn-ийн автомат туслах (бот). Асуултаа бичээрэй. Ажилтантай ярихыг хүсвэл «ажилтан» гэж бичнэ үү. Автомат хариулт хүлээн авахаа болихыг хүсвэл «зогс» гэж бичээрэй.',
  OPT_OUT_CONFIRM: 'Ойлголоо, автомат хариулт илгээхээ зогсоолоо. Ажилтантай ярихыг хүсвэл «ажилтан», дахин асаахыг хүсвэл «эхлэх» гэж бичнэ үү.',
  OPT_IN_CONFIRM: 'Автомат туслах дахин асалаа. Асуултаа бичээрэй.',
  // Agent-facing notices posted into the Bitrix24 chat.
  AGENT_FAIL_EXPIRED: '[SYSTEM] Таны сүүлийн хариу хүргэгдсэнгүй: хэрэглэгчийн сүүлийн мессежээс 7 хоногоос илүү хугацаа өнгөрсөн тул Meta зөвшөөрөхгүй.',
  AGENT_FAIL_OPTED_OUT: '[SYSTEM] Таны хариу хүргэгдсэнгүй: хэрэглэгч автомат болон бусад мессеж хүлээн авахаас татгалзсан.',
  AGENT_FAIL_SEND: '[SYSTEM] Таны сүүлийн хариу хүргэгдсэнгүй: Meta алдаа буцаалаа. Дараа дахин оролдоно уу.',
} as const;

export function fill(tpl: string, vars: Record<string, string | number>): string {
  return tpl.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));
}

/** Handoff notice: HANDOFF_OPEN in working hours, otherwise HANDOFF_CLOSED_HOURS naming the opening time. The handoff happens either way. */
export function handoffNotice(cfg: Pick<Config, 'WORK_DAYS' | 'WORK_OPEN' | 'WORK_CLOSE' | 'WORK_TZ'>, now: Date): string {
  return isWorkingTime(now, cfg) ? T.HANDOFF_OPEN : fill(T.HANDOFF_CLOSED_HOURS, { open_time: cfg.WORK_OPEN });
}
