import { readFile } from 'node:fs/promises';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { createPool } from './db/index.js';
import { migrate } from './db/migrate.js';
import { createMetaSender } from './meta/send.js';
import { createBitrixClient } from './bitrix/client.js';
import { buildServer } from './server.js';
import { MockOrderService } from './orders/mock.js';
import { withTimeoutAndRetry } from './orders/resilient.js';
import { createRateLimiter } from './core/rate-limit.js';
import { createKeyedQueue } from './core/keyed-queue.js';
import { closeIdleHumanConversations } from './db/queries.js';
import { recoverPending } from './core/pipeline.js';
import { createLlmClient } from './llm/client.js';

const cfg = loadConfig();
const log = createLogger(cfg.LOG_LEVEL);
const pool = createPool(cfg.DATABASE_URL);
await migrate(pool);

const bitrix = createBitrixClient(cfg, pool, log);
// TODO(team): the Order API contract is not available yet, so the mock is used. Swap in HttpOrderService when it is.
log.warn('Using MockOrderService (fictional data): Order API contract not provided');
const orders = withTimeoutAndRetry(new MockOrderService());
const run = createKeyedQueue();
const llm = createLlmClient(cfg);
// content/faq.md is TODO(team). Without it (or without LLM settings) every non-lookup question goes to a human.
const faq = await readFile(cfg.FAQ_PATH, 'utf8').then((t) => t.trim() || null).catch(() => null);
if (!llm) log.warn('AI step disabled: set LLM_PROVIDER, LLM_MODEL and the provider API key to enable it');
if (!faq) log.warn({ path: cfg.FAQ_PATH }, 'FAQ missing or empty: every non-lookup question will be handed to a human');
const deps = { cfg, pool, log, sendMeta: createMetaSender(cfg), bitrix, orders, allow: createRateLimiter(10, 60_000), llm, faq, run };
const app = buildServer(deps);
await app.listen({ port: cfg.PORT, host: '0.0.0.0' });
const recovered = await recoverPending(deps, run);
if (recovered) log.info({ recovered }, 'reprocessing unprocessed messages after startup');

// Return to the bot: a human chat with no activity for RETURN_TO_BOT_HOURS is closed (the next message starts in `bot`).
setInterval(() => {
  closeIdleHumanConversations(pool, cfg.RETURN_TO_BOT_HOURS)
    .then((n) => { if (n) log.info({ closed: n }, 'idle human chats returned to bot'); })
    .catch((e) => log.error({ err: (e as Error).message }, 'idle sweep failed'));
}, 10 * 60_000).unref();
