import type { Logger } from './logger.js';

/**
 * Graceful stop on SIGTERM/SIGINT: stop the timers, stop accepting requests, wait for queued and running work, close
 * the pool, exit 0. Docker sends SIGKILL 10 s after SIGTERM, so after `limitMs` it exits 1 with work unfinished; that
 * work stays `received` and the next start recovers it. A second signal exits 1 at once.
 */
export function createShutdown(o: {
  log: Logger; stop: () => void; close: () => Promise<void>; idle: () => Promise<void>; end: () => Promise<void>;
  exit: (code: number) => void; limitMs?: number;
}): (signal: string) => Promise<void> {
  const { log, limitMs = 8000 } = o;
  let started = false;
  return async (signal) => {
    if (started) {
      log.warn({ signal }, 'second signal: exiting without waiting');
      o.exit(1);
      return;
    }
    started = true;
    log.info({ signal }, 'shutting down: finishing messages in progress');
    const timer = setTimeout(() => {
      log.error({ limitMs }, 'shutdown limit reached: exiting with work unfinished (recovered at the next start)');
      o.exit(1);
    }, limitMs);
    let code = 0;
    try {
      o.stop();
      await o.close();
      await new Promise((r) => setImmediate(r)); // a request that just finished may still queue its message
      await o.idle();
      await o.end();
      log.info('shutdown complete');
    } catch (e) {
      log.error({ err: (e as Error).message }, 'shutdown failed');
      code = 1;
    }
    clearTimeout(timer);
    o.exit(code);
  };
}
