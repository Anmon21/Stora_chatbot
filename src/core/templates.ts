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
} as const;

export function fill(tpl: string, vars: Record<string, string | number>): string {
  return tpl.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));
}
