/** Runs at most `limit` tasks at once, in the order they were added. */
export class Queue {
  private running = 0;
  private waiting: (() => void)[] = [];

  constructor(readonly limit: number) {
    if (limit < 1) throw new Error('queue limit must be at least 1');
  }

  get active() {
    return this.running;
  }

  get pending() {
    return this.waiting.length;
  }

  async add<T>(task: () => Promise<T>): Promise<T> {
    if (this.running >= this.limit) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.running++;
    try {
      return await task();
    } finally {
      this.running--;
      this.waiting.shift()?.();
    }
  }
}

export function defaultConcurrency(): number {
  const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 2;
  return Math.max(1, Math.min(4, Math.floor(cores / 2)));
}
