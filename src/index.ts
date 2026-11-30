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
import { recoverPending } from './core/pipeline.js';

const cfg = loadConfig();
const log = createLogger(cfg.LOG_LEVEL);
const pool = createPool(cfg.DATABASE_URL);
await migrate(pool);

const bitrix = createBitrixClient(cfg, pool, log);
// TODO(team): the Order API contract is not available yet, so the mock is used. Swap in HttpOrderService when it is.
log.warn('Using MockOrderService (fictional data): Order API contract not provided');
const orders = withTimeoutAndRetry(new MockOrderService());
const run = createKeyedQueue();
const deps = { cfg, pool, log, sendMeta: createMetaSender(cfg), bitrix, orders, allow: createRateLimiter(10, 60_000), run };
const app = buildServer(deps);
await app.listen({ port: cfg.PORT, host: '0.0.0.0' });
const recovered = await recoverPending(deps, run);
if (recovered) log.info({ recovered }, 'reprocessing unprocessed messages after startup');
