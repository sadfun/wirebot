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
import { formatThinkingBlock } from "./progress.js";

/**
 * Channel-agnostic streaming reply: one editable progress message, deleted once
 * the final answer has been posted as a new message, because edits don't notify
 * anyone and the answer belongs below any follow-ups sent during the turn. Edits
 * are throttled to one per `editIntervalMs`. It shows the work alone and not the
 * answer so far, which would stand beside the whole one where the message could
 * not be deleted. Connectors supply the transport; all draft/lifecycle state
 * lives here.
 */
export abstract class DraftReplyStream implements OutboundStream {
  /** What the progress message is to say. */
  #progress = "";
  #messageId: string | undefined;
  readonly #drafts: DraftThrottle;
  #loggedActions = 0;
  #lastReasoning = "";
  readonly #channelLabel: string;
  readonly #isAway: (error: unknown) => boolean;
  /** The progress was refused, or may stand where nobody can edit or delete it: no other is posted. */
  #isGivenUp = false;
  protected readonly logger: Logger;

  /** `isAway` tells by its error that a message surely was not posted, and may be later. */
  protected constructor(
    logger: Logger,
    channelLabel: string,
    editIntervalMs: number,
    isAway: (error: unknown) => boolean,
  ) {
    this.logger = logger;
    this.#isAway = isAway;
    this.#channelLabel = channelLabel;
    this.#drafts = new DraftThrottle(
      editIntervalMs,
      async () => await this.draw(),
      (error) => {
        logger.debug(`${channelLabel} progress could not be shown`, {
          error: errorMessage(error),
        });
      },
    );
  }

  /** Post the progress message and return its channel-native message id. */
  protected abstract postInitial(progress: string): Promise<string>;

  /** Edit the progress message in place. */
  protected abstract update(messageId: string, progress: string): Promise<void>;

  /** Delete the progress message when the turn ends. */
  protected abstract remove(messageId: string): Promise<void>;

  /** Post the answer as new messages, as `complete` does. */
  protected abstract deliver(
    text: string,
    files: readonly OutboundAttachment[],
  ): Promise<readonly LostFile[]>;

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
    const block = formatThinkingBlock(progress);
    if (block === this.#progress) return;
    this.#progress = block;
    this.#drafts.schedule();
  }

  public async complete(
    text: string,
    files: readonly OutboundAttachment[] = [],
  ): Promise<readonly LostFile[]> {
    await this.#drafts.stop();
    try {
      const lost = await this.deliver(text, files);
      if (text.length > 0) this.logger.info("Answer delivered", { chars: text.length });
      return lost;
    } finally {
      await this.removeProgress();
    }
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
    if (this.#messageId !== undefined) {
      await this.update(this.#messageId, this.#progress);
      return;
    }
    if (this.#isGivenUp) return;
    try {
      this.#messageId = await this.postInitial(this.#progress);
    } catch (error) {
      this.#isGivenUp = !this.#isAway(error);
      throw error;
    }
  }
}
