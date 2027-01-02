/**
 * Answering a person in a Discord channel: replies that stream, texts and
 * questions. A reply's first message answers the person's own.
 */
import { SnowflakeUtil } from "discord.js";
import type {
  LostFile,
  MessageResponder,
  OutboundAttachment,
  OutboundStream,
  Question,
  SendOptions,
} from "../../core/channel.js";
import type { Logger } from "../../shared/logger.js";
import { DraftReplyStream } from "../draft-stream.js";
import { splitMarkdown } from "../markdown.js";
import { type DiscordMessagingApi, isAway } from "./api.js";
import type { CommandAnswer } from "./command-answer.js";
import { DiscordPoster, discordTextLimit, linkRow } from "./post.js";
import type { DiscordQuestions } from "./questions.js";

const editIntervalMs = 1_500;

/** Where answers go, and to whom. */
export interface ReplyChat {
  readonly channelId: string;
  /** Whose questions these are to answer. */
  readonly userId: string;
  /** The person's message, when it stands in the same channel. */
  readonly replyToMessageId?: string | undefined;
  /** The place for a command's first answer. */
  readonly answer?: CommandAnswer | undefined;
}

export interface DiscordResponderOptions extends ReplyChat {
  readonly api: DiscordMessagingApi;
  readonly questions: DiscordQuestions;
  readonly logger: Logger;
}

export class DiscordResponder implements MessageResponder {
  readonly #options: DiscordResponderOptions;
  /** Whether the person's message has had an answer; the texts after it follow on their own. */
  #answered = false;

  public constructor(options: DiscordResponderOptions) {
    this.#options = options;
  }

  public createStream(): OutboundStream {
    this.#answered = true;
    void this.#options.answer?.dismiss();
    return new DiscordReplyStream(this.#options);
  }

  public async sendText(text: string, options?: SendOptions): Promise<void> {
    const { api, channelId, replyToMessageId, answer, logger } = this.#options;
    logger.info("Discord reply", { chars: text.length });
    const buttons = options?.button === undefined ? undefined : [linkRow(options.button)];
    const replyTo = this.#answered ? undefined : replyToMessageId;
    this.#answered = true;
    if ((await answer?.text(splitMarkdown(text, discordTextLimit), buttons)) === true) return;
    if (options?.isPrivate === true) {
      await this.sendText("Choose `/web` from the menu of commands: you alone see its answer.");
      return;
    }
    await new DiscordPoster(api, channelId, logger, replyTo).post(text, [], buttons);
  }

  public async ask(
    question: Question,
    signal?: AbortSignal,
  ): Promise<readonly string[] | undefined> {
    const { questions, channelId, userId, answer } = this.#options;
    return await questions.ask(channelId, userId, question, signal, answer);
  }

  public async showTyping(): Promise<void> {
    await this.#options.api.sendTyping(this.#options.channelId);
  }
}

class DiscordReplyStream extends DraftReplyStream {
  readonly #api: DiscordMessagingApi;
  readonly #channelId: string;
  readonly #replyToMessageId: string | undefined;
  readonly #poster: DiscordPoster;
  readonly #nonce = SnowflakeUtil.generate().toString();

  public constructor({ api, channelId, replyToMessageId, logger }: DiscordResponderOptions) {
    super(logger, "Discord", editIntervalMs, isAway);
    this.#api = api;
    this.#channelId = channelId;
    this.#replyToMessageId = replyToMessageId;
    this.#poster = new DiscordPoster(api, channelId, logger, replyToMessageId);
  }

  protected async postInitial(progress: string): Promise<string> {
    const posting = this.#api.postMessage({
      channelId: this.#channelId,
      content: progress,
      replyToMessageId: this.#replyToMessageId,
      nonce: this.#nonce,
    });
    void this.#api.sendTyping(this.#channelId).catch(() => undefined);
    return await posting;
  }

  protected async update(messageId: string, progress: string): Promise<void> {
    await this.#api.updateMessage({ channelId: this.#channelId, messageId, content: progress });
  }

  protected async remove(messageId: string): Promise<void> {
    await this.#api.deleteMessage(this.#channelId, messageId);
  }

  protected async deliver(
    text: string,
    files: readonly OutboundAttachment[],
  ): Promise<readonly LostFile[]> {
    return await this.#poster.post(text, files);
  }
}
