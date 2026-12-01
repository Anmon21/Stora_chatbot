export type KeyedQueue = {
  <T>(key: string, task: () => Promise<T>): Promise<T>;
  /** Counts work that runs outside the queue (agent replies, recovery) for `idle`. */
  track<T>(work: Promise<T>): Promise<T>;
  /** Resolves when no task is queued or running and no tracked work is left, including work added while waiting. */
  idle(): Promise<void>;
};

/** Runs tasks one at a time per key, so one conversation's messages never race on state. */
export function createKeyedQueue(): KeyedQueue {
  const tails = new Map<string, Promise<unknown>>();
  const tracked = new Set<Promise<unknown>>();
  function run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = tails.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    tails.set(key, next);
    next.finally(() => { if (tails.get(key) === next) tails.delete(key); }).catch(() => {});
    return next;
  }
  function track<T>(work: Promise<T>): Promise<T> {
    tracked.add(work);
    work.finally(() => tracked.delete(work)).catch(() => {});
    return work;
  }
  async function idle() {
    while (tails.size || tracked.size) {
      await Promise.allSettled([...tails.values(), ...tracked]);
      await new Promise((r) => setImmediate(r)); // let the cleanup callbacks above run
    }
  }
  return Object.assign(run, { track, idle });
}
