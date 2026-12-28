import type {
  LostFile,
  OutboundAttachment,
  OutboundStream,
  ProgressSnapshot,
} from "../core/channel.js";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { truncate } from "../shared/text.js";
import { CompletionGuard } from "./completion-guard.js";
import { DraftThrottle } from "./draft-throttle.js";
import { postReply } from "./post-reply.js";
import { formatThinkingBlock, splitMessageText } from "./progress.js";

/**
 * Channel-agnostic streaming reply: one editable progress message, deleted once
 * the final answer has been posted as a new message, because edits don't notify
 * anyone and the answer belongs below any follow-ups sent during the turn. Edits
 * are throttled to one per `editIntervalMs`. Connectors supply the transport
 * (post/update/delete) and the channel-specific text rendering; all
 * draft/lifecycle state lives here.
 */
export abstract class DraftReplyStream implements OutboundStream {
  #progress: ProgressSnapshot = { actions: [], plan: [] };
  #messageId: string | undefined;
  #starting: Promise<void> | undefined;
  #lastPublishedText = "";
  readonly #lifecycle = new CompletionGuard();
  readonly #throttle: DraftThrottle;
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
    this.#throttle = new DraftThrottle(limits.editIntervalMs, async () => await this.flushDraft(), {
      onError: (error: unknown) => {
        this.logger.debug(`${channelLabel} draft update failed`, {
          error: errorMessage(error),
        });
      },
    });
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

  /** Runs once the initial post is in flight, before it is awaited. */
  protected afterStartInitiated(): Promise<void> {
    return Promise.resolve();
  }

  public async start(initialProgress?: ProgressSnapshot): Promise<void> {
    if (this.#lifecycle.closed || this.#messageId !== undefined) return;
    if (this.#starting !== undefined) return await this.#starting;
    if (initialProgress !== undefined) this.#progress = initialProgress;
    const preview = this.preview();
    const post = this.postInitial(preview)
      .then((messageId) => {
        this.#messageId = messageId;
        this.#throttle.touch();
        this.#lastPublishedText = preview;
        if (this.#throttle.dirty) this.scheduleDraft(true);
      })
      .catch((error: unknown) => {
        this.logger.debug(`${this.#channelLabel} progress message could not be posted`, {
          error: errorMessage(error),
        });
      });
    this.#starting = post;
    await this.afterStartInitiated();
    try {
      await post;
    } finally {
      this.#starting = undefined;
    }
  }

  public setProgress(progress: ProgressSnapshot): void {
    if (this.#lifecycle.closed) return;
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
    this.#progress = progress;
    this.scheduleDraft();
  }

  public appendFinal(_delta: string): void {
    // Keep the editable message as an unambiguous progress placeholder until
    // complete() can post the authoritative final text. If a streamed preview
    // were published first and the final delete failed, that stale preview
    // would stay beside the full answer.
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
    files: readonly OutboundAttachment[],
  ): Promise<readonly LostFile[]> {
    this.#throttle.clear();
    await this.#starting?.catch(() => undefined);
    await this.#throttle.settle();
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
    if (this.#messageId !== undefined) await this.removeProgress(this.#messageId);
    return lost;
  }

  private async removeProgress(messageId: string): Promise<void> {
    try {
      await this.remove(messageId);
    } catch (error) {
      this.logger.warn(`${this.#channelLabel} progress message could not be deleted`, {
        error: errorMessage(error),
      });
    }
  }

  private scheduleDraft(immediate = false): void {
    if (this.#lifecycle.closed) return;
    if (this.#messageId === undefined) {
      // No progress message yet; start() re-schedules once it is posted.
      this.#throttle.markDirty();
      return;
    }
    this.#throttle.schedule(immediate);
  }

  private async flushDraft(): Promise<void> {
    const messageId = this.#messageId;
    if (this.#lifecycle.closed || messageId === undefined) return;
    const preview = this.preview();
    if (preview === this.#lastPublishedText) return;
    await this.update(messageId, preview);
    this.#lastPublishedText = preview;
  }

  private preview(): string {
    return this.renderProgress(formatThinkingBlock(this.#progress)).slice(0, this.#textLimit);
  }
}
