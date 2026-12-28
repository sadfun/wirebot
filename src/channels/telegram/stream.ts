/** A reply as it is made: its preview while the agent works, then the reply itself, once. */
import type {
  LostFile,
  OutboundAttachment,
  OutboundStream,
  ProgressSnapshot,
} from "../../core/channel.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { CompletionGuard } from "../completion-guard.js";
import type { TelegramPlace } from "./place.js";
import type { TelegramPoster } from "./poster.js";
import type { ReplyPreview } from "./preview.js";

export class TelegramReplyStream implements OutboundStream {
  readonly #place: TelegramPlace;
  readonly #preview: ReplyPreview;
  readonly #poster: TelegramPoster;
  readonly #logger: Logger;
  readonly #lifecycle = new CompletionGuard();

  public constructor(
    place: TelegramPlace,
    preview: ReplyPreview,
    poster: TelegramPoster,
    logger: Logger,
  ) {
    this.#place = place;
    this.#preview = preview;
    this.#poster = poster;
    this.#logger = logger;
  }

  /** The agent need not wait for the first draft, which Telegram's limits may hold back. */
  public start(initialProgress?: ProgressSnapshot): Promise<void> {
    if (initialProgress !== undefined) this.#preview.showProgress(initialProgress);
    this.#preview.start();
    return Promise.resolve();
  }

  public setProgress(progress: ProgressSnapshot): void {
    this.#preview.showProgress(progress);
  }

  public clearFinal(): void {
    this.#preview.clearText();
  }

  public appendFinal(delta: string): void {
    this.#preview.appendText(delta);
  }

  public async complete(
    text: string,
    attachments: readonly OutboundAttachment[] = [],
  ): Promise<readonly LostFile[]> {
    return await this.#lifecycle.run(async () => await this.finish(text, attachments));
  }

  public async fail(message: string): Promise<void> {
    await this.complete(message);
  }

  private async finish(
    text: string,
    attachments: readonly OutboundAttachment[],
  ): Promise<readonly LostFile[]> {
    await this.#preview.stop();
    const post = async (): Promise<readonly LostFile[]> =>
      await this.#poster.post(this.#place, { text, attachments }, this.#preview);
    try {
      return await (attachments.length === 0
        ? post()
        : this.#preview.whileSending(attachments.length, text, post));
    } catch (error) {
      this.#logger.warn("Telegram reply could not be delivered", { error: errorMessage(error) });
      return attachments.map(({ filename }) => ({ filename }));
    }
  }
}
