import { providerErrorFromCode } from './provider-error';

interface FlightEntry<TValue> {
  readonly key: string;
  readonly promise: Promise<TValue>;
  waiters: number;
  aborted: boolean;
  readonly abort: () => void;
}

/**
 * Coalesces concurrent catalog fetches for the same credential key while isolating
 * per-caller AbortSignals. When the final waiter aborts, the flight is evicted
 * synchronously before aborting the underlying request so an immediate retry
 * never attaches to a cancelled promise.
 */
export class SharedCatalogFlight<TValue> {
  private readonly pending = new Map<string, FlightEntry<TValue>>();

  async run(
    key: string | undefined,
    signal: AbortSignal,
    timeoutMs: number,
    loader: (fetchSignal: AbortSignal) => Promise<TValue>,
  ): Promise<TValue> {
    signal.throwIfAborted();

    const existing = key !== undefined ? this.pending.get(key) : undefined;
    let entry: FlightEntry<TValue>;
    if (existing && !existing.aborted) {
      entry = existing;
    } else {
      const controller = new AbortController();
      const fetchSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
      const promise = (async () => await loader(fetchSignal))();
      const created: FlightEntry<TValue> = {
        key: key ?? '',
        promise,
        waiters: 0,
        aborted: false,
        abort: () => {
          created.aborted = true;
          if (key !== undefined && this.pending.get(key) === created) {
            this.pending.delete(key);
          }
          controller.abort();
        },
      };
      if (key !== undefined) {
        this.pending.set(key, created);
        const cleanup = () => {
          if (this.pending.get(key) === created) {
            this.pending.delete(key);
          }
        };
        void promise.then(cleanup, cleanup);
      } else {
        // Prevent unhandled rejections if the lone unkeyed waiter aborts before settlement.
        void promise.then(
          () => undefined,
          () => undefined,
        );
      }
      entry = created;
    }

    entry.waiters += 1;
    const activeEntry = entry;
    return await new Promise<TValue>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
        if (activeEntry.waiters === 0) {
          activeEntry.abort();
        }
        reject(providerErrorFromCode('ABORTED'));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      activeEntry.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
          reject(error);
        },
      );
    });
  }
}
