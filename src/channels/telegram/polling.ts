/**
 * The bot's updates from Telegram for as long as the connector runs. grammY's
 * runner gives up for good when another program takes the updates (its own
 * getUpdates, or a webhook) or the token is refused, and here also after a
 * minute of failed polls. Then this says what happened, waits, and polls
 * again, longer each time up to a minute: whatever else holds the token, it
 * never ends Wirebot.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { type RunnerHandle, type RunnerOptions, run } from "@grammyjs/runner";
import { type Bot, GrammyError } from "grammy";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";

const firstWaitMs = 5_000;
const longestWaitMs = 60_000;
/** A runner that waits before its next try, as Telegram asked of it, does not hear a stop. */
const stopWaitMs = 1_000;

export class TelegramPolling {
  readonly #bot: Bot;
  readonly #options: RunnerOptions;
  readonly #logger: Logger;
  readonly #stopped = new AbortController();
  #runner: RunnerHandle | undefined;
  #waitMs = firstWaitMs;

  public constructor(bot: Bot, options: RunnerOptions, logger: Logger) {
    this.#bot = bot;
    // The runner's own pauses double without end; past a minute, a pause here is at most one.
    this.#options = { ...options, maxRetryTime: longestWaitMs };
    this.#logger = logger;
  }

  public start(): void {
    const runner = run(this.#bot, { runner: this.#options });
    this.#runner = runner;
    const began = Date.now();
    void runner.task()?.catch(async (error: unknown) => {
      await this.again(error, Date.now() - began);
    });
  }

  public async stop(): Promise<void> {
    this.#stopped.abort();
    await Promise.race([this.#runner?.stop(), sleep(stopWaitMs, undefined, { ref: false })]);
  }

  private async again(error: unknown, ranMs: number): Promise<void> {
    if (this.#stopped.signal.aborted) return;
    // Polls that went on for a while were answered: this is new trouble, not more of the last.
    if (ranMs > longestWaitMs) this.#waitMs = firstWaitMs;
    const waitMs = this.#waitMs;
    this.#waitMs = Math.min(waitMs * 2, longestWaitMs);
    this.#logger.warn(`${whatHappened(error)} Polling again in ${waitMs / 1_000} s.`, {
      error: errorMessage(error),
    });
    try {
      await sleep(waitMs, undefined, { signal: this.#stopped.signal });
    } catch {
      return;
    }
    this.start();
  }
}

function whatHappened(error: unknown): string {
  if (!(error instanceof GrammyError))
    return "Telegram has not given the bot's updates for a minute.";
  if (error.error_code === 409 && /webhook/iu.test(error.description)) {
    return "A webhook is set for the bot, so Telegram sends its updates there and Wirebot hears nothing on Telegram. Another program set it with setWebhook; it stays until it is removed with deleteWebhook.";
  }
  if (error.error_code === 409) {
    return "Another program read the bot's updates with its token (getUpdates), which ended Wirebot's poll; Telegram gives them to one reader at a time.";
  }
  if (error.error_code === 401) {
    return "Telegram refused the bot's token: it was revoked in BotFather, or the bot was logged out with logOut.";
  }
  return "Telegram has not given the bot's updates for a minute.";
}
