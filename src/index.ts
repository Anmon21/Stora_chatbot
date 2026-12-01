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
import { closeIdleHumanConversations, databaseNow, deleteOldMessageText, type Cutoff } from './db/queries.js';
import { recover } from './core/recovery.js';
import { createShutdown } from './shutdown.js';
import { createLlmClient } from './llm/client.js';
import { createAlerter } from './core/alerts.js';

const cfg = loadConfig();
const log = createLogger(cfg.LOG_LEVEL);
const alert = createAlerter({ url: cfg.ALERT_WEBHOOK_URL, log });
const pool = createPool(cfg.DATABASE_URL);
// An idle connection dropped by a database restart emits 'error'; without a listener that would end the process.
pool.on('error', (e) => {
  log.error({ err: e.message }, 'database connection error');
  alert('processing_failed');
});
await migrate(pool);

const bitrix = createBitrixClient(cfg, pool, log, () => alert('bitrix_refresh_failed'));
// TODO(team): the Order API contract is not available yet, so the mock is used. Swap in HttpOrderService when it is.
log.warn('Using MockOrderService (fictional data): Order API contract not provided');
const orders = withTimeoutAndRetry(new MockOrderService());
const run = createKeyedQueue();
const llm = createLlmClient(cfg);
// content/faq.md is TODO(team). Without it (or without LLM settings) every non-lookup question goes to a human.
const faq = await readFile(cfg.FAQ_PATH, 'utf8').then((t) => t.trim() || null).catch(() => null);
if (!llm) log.warn('AI step disabled: set GEMINI_API_KEY and LLM_MODEL to enable it');
if (!faq) log.warn({ path: cfg.FAQ_PATH }, 'FAQ missing or empty: every non-lookup question will be handed to a human');
const deps = {
  cfg, pool, log, sendMeta: createMetaSender(cfg), bitrix, orders, allow: createRateLimiter(10, 60_000), llm, faq, alert,
  run, track: run.track, inbound: { active: new Set<string>(), unrecorded: new Set<string>() }, sending: new Set<string>(),
};
const app = buildServer(deps);
const timers: NodeJS.Timeout[] = [];

// SIGTERM (docker stop/restart) and SIGINT: finish the work in progress, then exit, within Docker's 10 s.
const shutdown = createShutdown({
  log, exit: (code) => process.exit(code),
  stop: () => timers.forEach((t) => clearInterval(t)),
  close: () => app.close(),
  idle: () => run.idle(),
  end: () => pool.end(),
});
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

const runRecovery = (cutoff: Cutoff) => run.track(recover(deps, cutoff)).catch((e) => {
  log.error({ err: (e as Error).message }, 'recovery of unprocessed messages failed');
  alert('processing_failed');
});
// Everything stored before this process listens was left by an earlier one (the webhook handles what comes after).
const startedAt = await databaseNow(pool);
await app.listen({ port: cfg.PORT, host: '0.0.0.0' });
void runRecovery({ createdBefore: startedAt });
// A message whose processing never finished in this process (for example, the database was down) is retried here.
timers.push(setInterval(() => void runRecovery({ olderThanSeconds: 5 * 60 }), 10 * 60_000).unref());

// Retention: message text older than RETENTION_DAYS is deleted at startup and then daily, as the privacy page promises.
const purgeOldText = () => deleteOldMessageText(pool, cfg.RETENTION_DAYS)
  .then((n) => log.info({ cleared: n }, 'old message text deleted'))
  .catch((e) => {
    log.error({ err: (e as Error).message }, 'message text deletion failed');
    alert('processing_failed');
  });
void purgeOldText();
timers.push(setInterval(() => void purgeOldText(), 24 * 60 * 60_000).unref());

// Return to the bot: a human chat with no activity for RETURN_TO_BOT_HOURS is closed (the next message starts in `bot`).
timers.push(setInterval(() => {
  closeIdleHumanConversations(pool, cfg.RETURN_TO_BOT_HOURS)
    .then((n) => { if (n) log.info({ closed: n }, 'idle human chats returned to bot'); })
    .catch((e) => {
      log.error({ err: (e as Error).message }, 'idle sweep failed');
      alert('processing_failed');
    });
}, 10 * 60_000).unref());
