import type {
  LostFile,
  OutboundAttachment,
  OutboundStream,
  ProgressSnapshot,
} from "../core/channel.js";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { truncate } from "../shared/text.js";
import { DraftThrottle } from "./draft-throttle.js";
import { postReply } from "./post-reply.js";
import { formatThinkingBlock, splitMessageText } from "./progress.js";

/**
 * Channel-agnostic streaming reply: one editable progress message, deleted once
 * the final answer has been posted as a new message, because edits don't notify
 * anyone and the answer belongs below any follow-ups sent during the turn. Edits
 * are throttled to one per `editIntervalMs`. It shows the work alone and not the
 * answer so far, which would stand beside the whole one where the message could
 * not be deleted. Connectors supply the transport (post/update/delete) and the
 * channel-specific text rendering; all draft/lifecycle state lives here.
 */
export abstract class DraftReplyStream implements OutboundStream {
  /** What the progress message is to say. */
  #progress = "";
  #messageId: string | undefined;
  readonly #drafts: DraftThrottle;
  #loggedActions = 0;
  #lastReasoning = "";
  readonly #channelLabel: string;
  readonly #textLimit: number;
  readonly #filesPerMessage: number;
  readonly #bytesPerMessage: number | undefined;
  protected readonly logger: Logger;

  protected constructor(
    logger: Logger,
    channelLabel: string,
    limits: Readonly<{
      text: number;
      filesPerMessage: number;
      bytesPerMessage?: number;
      editIntervalMs: number;
    }>,
  ) {
    this.logger = logger;
    this.#drafts = new DraftThrottle(
      limits.editIntervalMs,
      async () => await this.draw(),
      (error) => {
        this.logger.debug(`${channelLabel} progress could not be shown`, {
          error: errorMessage(error),
        });
      },
    );
    this.#channelLabel = channelLabel;
    this.#textLimit = limits.text;
    this.#filesPerMessage = limits.filesPerMessage;
    this.#bytesPerMessage = limits.bytesPerMessage;
  }

  /** Post the progress message and return its channel-native message id. */
  protected abstract postInitial(content: string): Promise<string>;

  /**
   * Post part of the final answer as a new message in the same conversation,
   * its files in it. `content` is empty for files alone. Resolves with the
   * files it lost and named in the chat.
   */
  protected abstract post(
    content: string,
    files: readonly OutboundAttachment[],
  ): Promise<readonly LostFile[]>;

  /** Edit the progress message in place. */
  protected abstract update(messageId: string, content: string): Promise<void>;

  /** Delete the progress message when the turn ends. */
  protected abstract remove(messageId: string): Promise<void>;

  /** Adapt the rendered thinking block for the channel (e.g. entity escaping). */
  protected abstract renderProgress(block: string): string;

  /** Convert final markdown into the channel's message format. */
  protected abstract renderFinal(text: string): string;

  /** Cut the rendered final text to what one message takes. */
  protected splitFinal(text: string, limit: number): readonly string[] {
    return splitMessageText(text, limit);
  }

  public show(progress: ProgressSnapshot): void {
    // Mirror the run into stdout: every tool call once, and reasoning
    // summaries as they change.
    for (const action of progress.actions.slice(this.#loggedActions)) {
      this.logger.debug("Agent tool call", { action: action.label });
    }
    this.#loggedActions = Math.max(this.#loggedActions, progress.actions.length);
    const reasoning = (progress.summary ?? progress.message)?.trim();
    if (reasoning !== undefined && reasoning.length > 0 && reasoning !== this.#lastReasoning) {
      this.#lastReasoning = reasoning;
      this.logger.debug("Agent reasoning", { text: truncate(reasoning, 600) });
    }
    const block = this.renderProgress(formatThinkingBlock(progress)).slice(0, this.#textLimit);
    if (block === this.#progress) return;
    this.#progress = block;
    this.#drafts.schedule();
  }

  public async complete(
    text: string,
    files: readonly OutboundAttachment[] = [],
  ): Promise<readonly LostFile[]> {
    await this.#drafts.stop();
    if (text.length > 0) this.logger.info("Answer delivered", { chars: text.length });
    const texts = text.length === 0 ? [] : this.splitFinal(this.renderFinal(text), this.#textLimit);
    const lost = await postReply(
      { texts, files },
      {
        filesPerMessage: this.#filesPerMessage,
        bytesPerMessage: this.#bytesPerMessage,
        post: async (content, attached) => await this.post(content, attached),
        logger: this.logger,
      },
    );
    await this.removeProgress();
    return lost;
  }

  private async removeProgress(): Promise<void> {
    if (this.#messageId === undefined) return;
    try {
      await this.remove(this.#messageId);
      this.#messageId = undefined;
    } catch (error) {
      this.logger.warn(`${this.#channelLabel} progress message could not be deleted`, {
        error: errorMessage(error),
      });
    }
  }

  /** The first progress is posted, and what follows edits it. */
  private async draw(): Promise<void> {
    if (this.#messageId === undefined) this.#messageId = await this.postInitial(this.#progress);
    else await this.update(this.#messageId, this.#progress);
  }
}
