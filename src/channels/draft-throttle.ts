/**
 * Shows a state that keeps changing: one update at a time, at most one per
 * interval, each of what is newest as it begins. The first goes at once, and
 * so does what changed while it was on its way.
 */
export class DraftThrottle {
  readonly #intervalMs: number;
  readonly #update: () => Promise<void>;
  readonly #onError: (error: unknown) => void;
  /** When the next update may begin; undefined before the first. */
  #nextAt: number | undefined;
  /** There is something newer to show. */
  #isStale = false;
  #isStopped = false;
  #timer: NodeJS.Timeout | undefined;
  #inFlight: Promise<void> | undefined;

  public constructor(
    intervalMs: number,
    update: () => Promise<void>,
    onError: (error: unknown) => void,
  ) {
    this.#intervalMs = intervalMs;
    this.#update = update;
    this.#onError = onError;
  }

  /** Show the state as it is now, once it may be. */
  public schedule(): void {
    this.#isStale = true;
    if (this.#isStopped || this.#inFlight !== undefined || this.#timer !== undefined) return;
    const wait = (this.#nextAt ?? 0) - Date.now();
    if (wait <= 0) {
      this.begin();
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.begin();
    }, wait);
    this.#timer.unref();
  }

  /** Show no more; resolves once the update on its way has ended. */
  public async stop(): Promise<void> {
    this.#isStopped = true;
    clearTimeout(this.#timer);
    await this.#inFlight;
  }

  private begin(): void {
    this.#isStale = false;
    this.#nextAt = this.#nextAt === undefined ? 0 : Date.now() + this.#intervalMs;
    this.#inFlight = this.#update()
      .catch(this.#onError)
      .finally(() => {
        this.#inFlight = undefined;
        if (this.#isStale) this.schedule();
      });
  }
}
