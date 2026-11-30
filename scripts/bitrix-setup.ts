/**
 * Registers and activates the custom Open Channel connector on the TEST line.
 * Order (per Bitrix24 docs): imconnector.register -> activate -> connector.data.set -> status,
 * then binds OnImConnectorMessageAdd / OnImConnectorDialogFinish to our webhook.
 * Run after the Bitrix24 local app is installed (tokens stored by /bitrix/install).
 *   npm run bitrix:setup [-- --test-message]
 */
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { createPool } from '../src/db/index.js';
import { createBitrixClient } from '../src/bitrix/client.js';

const cfg = loadConfig();
const log = createLogger('info');
const pool = createPool(cfg.DATABASE_URL);
const bx = createBitrixClient(cfg, pool, log);
const connector = cfg.BITRIX_CONNECTOR_ID;
const line = cfg.BITRIX_LINE_ID;

const icon = 'data:image/svg+xml;charset=US-ASCII,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 70 71"><circle cx="35" cy="35" r="30" fill="#1f6feb"/></svg>');

try {
  console.log('register   ', await bx.call('imconnector.register', {
    ID: connector, NAME: 'Stora chatbot', ICON: { DATA_IMAGE: icon, COLOR: '#1f6feb', SIZE: '100%', POSITION: 'center' },
    PLACEMENT_HANDLER: `${cfg.PUBLIC_BASE_URL}/bitrix/placement`,
  }));
  console.log('activate   ', await bx.call('imconnector.activate', { CONNECTOR: connector, LINE: line, ACTIVE: '1' }));
  console.log('data.set   ', await bx.call('imconnector.connector.data.set', {
    CONNECTOR: connector, LINE: line, DATA: { ID: `${connector}_${line}`, NAME: 'Stora chatbot' },
  }));
  const status = await bx.status();
  console.log('status     ', status);
  if (!status.STATUS) throw new Error('Connector status is not true; check the line and connector settings in Bitrix24');

  // Bind events (event.bind errors if already bound; check event.get first).
  const handler = `${cfg.PUBLIC_BASE_URL}/webhooks/bitrix`;
  const bound = await bx.call<Array<{ event: string; handler: string }>>('event.get');
  for (const event of ['OnImConnectorMessageAdd', 'OnImConnectorDialogFinish']) {
    if (bound.some((b) => b.event.toLowerCase() === event.toLowerCase() && b.handler === handler)) {
      console.log('event.bind ', event, 'already bound');
    } else {
      console.log('event.bind ', event, await bx.call('event.bind', { event, handler }));
    }
  }

  if (process.argv.includes('--test-message')) {
    const id = `test_${Date.now()}`;
    const res = await bx.sendMessage({
      userId: 'test:0001', name: 'Test хэрэглэгч', chatId: 'test:0001', messageId: id, text: 'Тест мессеж (Stora chatbot setup)',
    });
    console.log('test msg   ', JSON.stringify(res));
  }
} catch (e) {
  console.error('setup failed:', (e as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
