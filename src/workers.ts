export function workerCount(value = process.env.ECHO_SYNC_WORKERS || '3') {
  if (!/^(?:[1-9]|[12]\d|3[0-2])$/.test(value)) throw new Error('ECHO_SYNC_WORKERS must be an integer from 1 to 32.');
  return Number(value);
}

// Both entry points submit independent jobs. A rejection releases the slot too.
export class WorkerPool {
  private pending: Array<() => void> = [];
  private running = 0;
  constructor(private limit = workerCount()) {}

  async run<T>(job: () => Promise<T>) {
    if (this.running >= this.limit) await new Promise<void>(resolve => this.pending.push(resolve));
    else this.running++;
    try { return await job(); }
    finally {
      const next = this.pending.shift();
      if (next) next();
      else this.running--;
    }
  }
}
