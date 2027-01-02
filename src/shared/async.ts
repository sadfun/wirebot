import { trimOldest } from "./collections.js";
import { BridgeError } from "./errors.js";

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new BridgeError(message)), timeoutMs);
    timer.unref();
  });

  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** Settles once the signal is aborted. */
export async function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** What the work comes to, not waited for any longer once the signal is aborted. */
export async function unlessAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  const result = await Promise.race([work, aborted(signal)]);
  signal.throwIfAborted();
  return result as T;
}

export class KeyedSerialQueue {
  readonly #tails = new Map<string, Promise<void>>();

  /** How many keys have work queued or a lease held. */
  public get size(): number {
    return this.#tails.size;
  }

  /** Whether the key has work queued or a lease held. */
  public isBusy(key: string): boolean {
    return this.#tails.has(key);
  }

  /** Settles once the work queued now, and the leases held now, have ended. */
  public async settled(): Promise<void> {
    await Promise.all(this.#tails.values());
  }

  /**
   * Reserve an idle key without waiting. Work submitted through `run` after
   * this succeeds waits until the returned lease is released.
   */
  public tryAcquire(key: string): Readonly<{ release: () => void }> | undefined {
    return this.#tails.has(key) ? undefined : this.lease(key);
  }

  public async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(key);
    const { release } = this.lease(key);
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  }

  private lease(key: string): Readonly<{ release: () => void }> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#tails.set(key, promise);
    return {
      release: () => {
        resolve();
        if (this.#tails.get(key) === promise) this.#tails.delete(key);
      },
    };
  }
}

/** Room for so many at once. */
export class Places {
  #free: number;
  #freed = Promise.withResolvers<void>();

  public constructor(count: number) {
    this.#free = count;
  }

  /** Take a place if there is one. */
  public tryTake(): boolean {
    if (this.#free === 0) return false;
    this.#free -= 1;
    return true;
  }

  /** Take a place once there is one; false when the signal is aborted before. */
  public async take(signal: AbortSignal): Promise<boolean> {
    while (!signal.aborted) {
      if (this.tryTake()) return true;
      await Promise.race([this.#freed.promise, aborted(signal)]);
    }
    return false;
  }

  public release(): void {
    this.#free += 1;
    this.#freed.resolve();
    this.#freed = Promise.withResolvers();
  }
}

/** Ask for something at most once in `ms`, and in between answer as it was; what failed is asked again. */
export function kept<T>(ms: number, ask: () => Promise<T>): () => Promise<T> {
  let last: { readonly until: number; readonly answer: Promise<T> } | undefined;
  return async () => {
    if (last === undefined || last.until <= Date.now()) {
      const asked = { until: Date.now() + ms, answer: ask() };
      last = asked;
      asked.answer.catch(() => {
        if (last === asked) last = undefined;
      });
    }
    return await last.answer;
  };
}

/** `kept` for each of many things by its id, the latest `limit` of them. */
export function keptEach<T>(
  ms: number,
  limit: number,
  ask: (id: string) => Promise<T>,
): (id: string) => Promise<T> {
  const each = new Map<string, () => Promise<T>>();
  return async (id) => {
    const answer = each.get(id) ?? kept(ms, async () => await ask(id));
    each.set(id, answer);
    trimOldest(each, limit);
    return await answer();
  };
}
