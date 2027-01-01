import { BridgeError } from "./errors.js";

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve: Deferred<T>["resolve"] | undefined;
  let reject: Deferred<T>["reject"] | undefined;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });

  if (resolve === undefined || reject === undefined) {
    throw new BridgeError("Failed to create deferred promise", "DEFERRED_INIT_FAILED");
  }
  return { promise, resolve, reject };
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new BridgeError(message, "TIMEOUT")), timeoutMs);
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
    if (this.#tails.has(key)) return undefined;
    let releasePromise: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      releasePromise = resolve;
    });
    this.#tails.set(key, current);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        releasePromise?.();
        if (this.#tails.get(key) === current) this.#tails.delete(key);
      },
    };
  }

  public async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#tails.set(key, current);

    await previous.catch(() => undefined);
    try {
      return await task();
    } finally {
      release?.();
      if (this.#tails.get(key) === current) this.#tails.delete(key);
    }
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
