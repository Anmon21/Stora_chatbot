import { z } from 'zod';
import { OUTBOUND_TIMEOUT_MS } from './timeouts.js';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM (24h)');
const tz = z.string().refine((v) => { try { new Intl.DateTimeFormat('en', { timeZone: v }); return true; } catch { return false; } }, 'must be a valid IANA timezone');
const workDays = z.string().transform((v) => v.split(',').map((x) => Number(x.trim())))
  .refine((a) => a.length > 0 && a.every((n) => Number.isInteger(n) && n >= 1 && n <= 7), 'must be a comma list of ISO weekdays 1 (Mon) to 7 (Sun)');

const schema = z.object({
  PORT: z.coerce.number().default(3000),
  PUBLIC_BASE_URL: z.string().url(),
  LOG_LEVEL: z.string().default('info'),
  DATABASE_URL: z.string().min(1),
  // TODO(team): order number regex. Empty = phone numbers only.
  ORDER_NUMBER_REGEX: z.string().optional().transform((v) => v || undefined).refine((v) => { if (!v) return true; try { new RegExp(v); return true; } catch { return false; } }, 'must be a valid regex'),

  META_APP_SECRET: z.string().min(1),
  META_VERIFY_TOKEN: z.string().min(1),
  META_GRAPH_VERSION: z.string().regex(/^v\d+\.\d+$/),
  MESSENGER_PAGE_ID: z.string().optional(),
  MESSENGER_PAGE_TOKEN: z.string().optional(),
  INSTAGRAM_ACCOUNT_ID: z.string().optional(),
  INSTAGRAM_TOKEN: z.string().optional(),

  BITRIX_CLIENT_ID: z.string().min(1),
  BITRIX_CLIENT_SECRET: z.string().min(1),
  BITRIX_DOMAIN: z.string().min(1),
  BITRIX_LINE_ID: z.coerce.number().int().positive(),
  // TODO(team): working hours (spec default: Mon-Sat 09:00-18:00 Ulaanbaatar) and return-to-bot timeout (default 12 h).
  WORK_DAYS: workDays.default([1, 2, 3, 4, 5, 6]),
  WORK_OPEN: hhmm.default('09:00'),
  WORK_CLOSE: hhmm.default('18:00'),
  WORK_TZ: tz.default('Asia/Ulaanbaatar'),
  RETURN_TO_BOT_HOURS: z.coerce.number().positive().default(12),

  // TODO(team): Gemini models to compare. Unset GEMINI_API_KEY or LLM_MODEL = no AI step (every non-lookup question goes to a human).
  // fetch quotes an invalid header value in its error, which would store the key in message meta. Never echo the value.
  GEMINI_API_KEY: z.string().transform((v) => v.trim() || undefined)
    .refine((v) => !v || !/[\s\p{Cc}]/u.test(v), 'must not contain spaces, line breaks or control characters').optional(),
  // The client adds `models/` to the URL itself: a value copied from the API docs would otherwise double it.
  LLM_MODEL: z.string().optional().transform((v) => v?.replace(/^models\//, '')),
  LLM_THINKING_LEVEL: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['minimal', 'low', 'medium', 'high']).default('minimal')),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(OUTBOUND_TIMEOUT_MS),
  LLM_MAX_TOKENS: z.coerce.number().int().positive().default(1024),
  FAQ_PATH: z.string().default('content/faq.md'),

  BITRIX_CONNECTOR_ID: z.string().regex(/^[a-z0-9_]+$/).default('stora_chatbot'),

  // Receives error alerts as a JSON POST {"text": ...}. Empty = alerts are only logged.
  ALERT_WEBHOOK_URL: z.string().transform((v) => v || undefined)
    .refine((v) => !v || (URL.canParse(v) && /^https?:$/.test(new URL(v).protocol)), 'must be an http(s) URL').optional(),

  // Days before stored message text is deleted (the privacy page says 90). Blank must mean the default, never 0.
  RETENTION_DAYS: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().positive().default(90)),
}).superRefine((c, ctx) => {
  // These models reject `minimal`: without this check every AI call would fail and every chat would go to a human.
  if (c.LLM_THINKING_LEVEL === 'minimal' && /^gemini-(3\.8-flash|4-)/.test(c.LLM_MODEL ?? '')) {
    ctx.addIssue({ code: 'custom', path: ['LLM_THINKING_LEVEL'], message: `"minimal" is not supported by ${c.LLM_MODEL}: use low, medium or high` });
  }
});

export type Config = z.infer<typeof schema>;

/** Fails fast with a readable list of missing/invalid variables. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  return parsed.data;
}
