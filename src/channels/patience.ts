/** Trying again what a messenger did not take for now. */
import { setTimeout as sleep } from "node:timers/promises";

/** What a connection that was never made fails with: nothing went over it. */
const neverMade: ReadonlySet<unknown> = new Set([
  "EADDRNOTAVAIL",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "ERR_PROXY_TUNNEL",
]);

/**
 * Whether what a call was to carry surely did not leave, by the error of the
 * fetch under it. After any other, such as a connection that broke or a silence,
 * the messenger may have taken it.
 */
export function neverLeft(error: unknown): boolean {
  return neverMade.has((error as { readonly code?: unknown } | undefined)?.code);
}

/**
 * How long something waits for a messenger that is away, all its tries and the
 * pauses between them together. What is said in one answer shares one: it does
 * not wait that long for each message.
 */
export class Patience {
  #leftMs: number;
  #hasFailed = false;

  public constructor(ms = 65_000) {
    this.#leftMs = ms;
  }

  /**
   * Post a message. One that failed before may have arrived all the same, so
   * before anything else is said the messenger is to answer `isThere`, which
   * leaves no copy in the chat.
   */
  public async post<T>(
    send: () => Promise<T>,
    isAway: (error: unknown) => boolean,
    isThere: () => Promise<unknown>,
  ): Promise<T> {
    if (this.#hasFailed) await this.do(isThere, () => true);
    this.#hasFailed = true;
    const posted = await this.do(send, isAway);
    this.#hasFailed = false;
    return posted;
  }

  /** Do the work, and again after a growing pause for as long as what stops it passes. */
  public async do<T>(work: () => Promise<T>, passes: (error: unknown) => boolean): Promise<T> {
    for (let pauseMs = 1_000; ; pauseMs *= 2) {
      const begun = performance.now();
      try {
        return await work();
      } catch (error) {
        this.#leftMs -= performance.now() - begun + pauseMs;
        if (!passes(error) || this.#leftMs < 0) throw error;
      }
      await sleep(pauseMs);
    }
  }
}
