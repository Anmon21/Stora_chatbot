import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { createPool } from './db/index.js';
import { migrate } from './db/migrate.js';
import { createMetaSender } from './meta/send.js';
import { createBitrixClient } from './bitrix/client.js';
import { buildServer } from './server.js';

const cfg = loadConfig();
const log = createLogger(cfg.LOG_LEVEL);
const pool = createPool(cfg.DATABASE_URL);
await migrate(pool);

const bitrix = createBitrixClient(cfg, pool, log);
const app = buildServer({ cfg, pool, log, sendMeta: createMetaSender(cfg), bitrix });
await app.listen({ port: cfg.PORT, host: '0.0.0.0' });
if (cfg.ECHO_MODE) log.warn('ECHO_MODE is on (Day 1 only)');
