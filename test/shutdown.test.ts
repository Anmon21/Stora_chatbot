import { describe, expect, it } from 'vitest';
import { createKeyedQueue } from '../src/core/keyed-queue.js';
import { createShutdown } from '../src/shutdown.js';
import { createLogger } from '../src/logger.js';

const later = <T>(ms: number, value?: T) => new Promise<T>((r) => setTimeout(() => r(value as T), ms));

describe('keyed queue idle and track', () => {
  it('idle resolves at once when nothing is queued', async () => {
    await expect(createKeyedQueue().idle()).resolves.toBeUndefined();
  });
  it('idle waits for queued and running tasks, also ones queued while waiting, and for failed ones', async () => {
    const run = createKeyedQueue();
    const done: string[] = [];
    void run('a', async () => { await later(20); done.push('a1'); void run('b', async () => { await later(20); done.push('b1'); }); });
    void run('a', async () => { await later(5); done.push('a2'); });
    run('c', async () => { await later(10); throw new Error('boom'); }).catch(() => {});
    await run.idle();
    expect(done.sort()).toEqual(['a1', 'a2', 'b1']);
  });
  it('idle waits for tracked work outside the queue', async () => {
    const run = createKeyedQueue();
    let finished = false;
    const p = run.track(later(20).then(() => { finished = true; return 7; }));
    await run.idle();
    expect(finished).toBe(true);
    await expect(p).resolves.toBe(7);
  });
});

describe('createShutdown', () => {
  const log = createLogger('silent');
  function harness(over: { close?: () => Promise<void>; idle?: () => Promise<void>; end?: () => Promise<void>; limitMs?: number } = {}) {
    const steps: string[] = [];
    const codes: number[] = [];
    let exited!: () => void;
    const exitedP = new Promise<void>((r) => { exited = r; });
    const shutdown = createShutdown({
      log,
      stop: () => { steps.push('stop'); },
      close: over.close ?? (async () => { steps.push('close'); }),
      idle: over.idle ?? (async () => { steps.push('idle'); }),
      end: over.end ?? (async () => { steps.push('end'); }),
      exit: (code) => { codes.push(code); exited(); },
      limitMs: over.limitMs ?? 1000,
    });
    return { shutdown, steps, codes, exitedP };
  }

  it('stops timers, closes the server, waits for work, closes the pool, then exits 0', async () => {
    const h = harness();
    await h.shutdown('SIGTERM');
    expect(h.steps).toEqual(['stop', 'close', 'idle', 'end']);
    expect(h.codes).toEqual([0]);
  });
  it('waits for work that is still running', async () => {
    let finished = false;
    const h = harness({ idle: () => later(50).then(() => { finished = true; }) });
    await h.shutdown('SIGTERM');
    expect(finished).toBe(true);
    expect(h.codes).toEqual([0]);
  });
  it('exits 1 at the limit when work never finishes', async () => {
    const h = harness({ idle: () => new Promise(() => {}), limitMs: 50 });
    const t0 = Date.now();
    void h.shutdown('SIGTERM');
    await h.exitedP;
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(h.codes).toEqual([1]);
  });
  it('a second signal exits 1 at once', async () => {
    const h = harness({ idle: () => new Promise(() => {}) });
    void h.shutdown('SIGTERM');
    await later(5);
    void h.shutdown('SIGINT');
    expect(h.codes).toEqual([1]);
  });
  it('exits 1 when a step fails', async () => {
    const h = harness({ end: async () => { throw new Error('pool'); } });
    await h.shutdown('SIGTERM');
    expect(h.codes).toEqual([1]);
  });
  it('the limit does not fire after a clean exit', async () => {
    const h = harness({ limitMs: 30 });
    await h.shutdown('SIGTERM');
    await later(60);
    expect(h.codes).toEqual([0]);
  });
});
