import { z } from 'zod';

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
  BITRIX_CONNECTOR_ID: z.string().regex(/^[a-z0-9_]+$/).default('stora_chatbot'),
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
