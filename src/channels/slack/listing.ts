/**
 * A list of Slack's, as its people or channels, which Slack gives page by page
 * and only so many times a minute: it is read whole, and kept for some minutes.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { WebAPIRateLimitedError } from "@slack/web-api";
import type { Known } from "../../core/access.js";
import { withTimeout } from "../../shared/async.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { isRefusal } from "./api.js";

/** One of a list. */
export interface Listed {
  readonly known: Known;
  /** What it is found by. */
  readonly names: readonly string[];
  /** Worth showing before anything is typed. */
  readonly likely: boolean;
}

export interface Page {
  readonly items: readonly Listed[];
  /** Where the next page begins; undefined, or empty, after the last. */
  readonly next: string | undefined;
}

/** As many as Slack gives at once. */
export const pageSize = 999;
/** A huge workspace's list is cut here: whoever is past it is found by their id. */
const mostPages = 20;
const keptForMs = 5 * 60_000;
/** How long whoever asks waits for a list that is being read. */
const patienceMs = 5_000;

export class Listing {
  readonly #page: (cursor: string | undefined) => Promise<Page>;
  readonly #logger: Logger;
  #items: readonly Listed[] = [];
  #readAt = Number.NEGATIVE_INFINITY;
  #reading: Promise<void> | undefined;

  public constructor(page: (cursor: string | undefined) => Promise<Page>, logger: Logger) {
    this.#page = page;
    this.#logger = logger;
  }

  /** Whether Slack has given the whole list, or refused it: until then, more may come. */
  public get isRead(): boolean {
    return this.#readAt > 0;
  }

  /** The list, or what has come of it while Slack takes its time. */
  public async items(): Promise<readonly Listed[]> {
    if (Date.now() - this.#readAt > keptForMs) {
      this.#reading ??= this.read().finally(() => {
        this.#reading = undefined;
      });
      await withTimeout(this.#reading, patienceMs, "Too slow.").catch(() => undefined);
    }
    return this.#items;
  }

  private async read(): Promise<void> {
    let items: readonly Listed[] = [];
    let cursor: string | undefined;
    try {
      for (let page = 0; page < mostPages; page += 1) {
        const { items: more, next } = await this.ask(cursor);
        items = [...items, ...more];
        // A list read before is worth more than the beginning of this one.
        if (items.length > this.#items.length) this.#items = items;
        if (next === undefined || next.length === 0) break;
        cursor = next;
      }
      this.#items = items;
      this.#readAt = Date.now();
    } catch (error) {
      this.#logger.warn("Slack did not list its people or channels", {
        error: errorMessage(error),
      });
      // It would refuse the next time too, as without the scope.
      if (isRefusal(error)) this.#readAt = Date.now();
    }
  }

  /** A page, once Slack takes the call: it says how long to wait. */
  private async ask(cursor: string | undefined): Promise<Page> {
    for (;;) {
      try {
        return await this.#page(cursor);
      } catch (error) {
        if (!(error instanceof WebAPIRateLimitedError)) throw error;
        await sleep(error.retryAfter * 1_000, undefined, { ref: false });
      }
    }
  }
}
