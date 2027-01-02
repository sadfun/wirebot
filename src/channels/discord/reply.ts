/**
 * Answering in a Discord channel: replies that stream, texts, questions, and
 * messages posted without anybody asking. A reply's first message answers the
 * person's own, and its files go with the last of its text.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  type MessageActionRowComponentBuilder,
} from "discord.js";
import type {
  ActionButton,
  LostFile,
  MessageCommandAction,
  MessageResponder,
  OutboundAttachment,
  OutboundMessage,
  OutboundStream,
  Question,
  SendOptions,
} from "../../core/channel.js";
import type { Logger } from "../../shared/logger.js";
import { encodeCommandAction } from "../command-actions.js";
import { DraftReplyStream } from "../draft-stream.js";
import { splitMarkdown } from "../markdown.js";
import { postReply } from "../post-reply.js";
import type { DiscordActionRow, DiscordMessagingApi } from "./api.js";
import type { CommandAnswer } from "./command-answer.js";
import type { DiscordQuestions } from "./questions.js";
import { discordBytesPerMessage, discordFilesPerMessage, prepareUpload } from "./upload.js";

const discordTextLimit = 2_000;
const editIntervalMs = 1_500;

/**
 * Post a message as the bot, its buttons under the end of its text, or under
 * the first of its files when it has none; rejects when nothing of it went,
 * and resolves with the files that did not.
 */
export async function publishDiscordMessage(
  api: DiscordMessagingApi,
  channelId: string,
  message: OutboundMessage,
  logger: Logger,
): Promise<readonly LostFile[]> {
  const { text, files, refused } = await prepareUpload(
    api,
    channelId,
    message.text,
    message.attachments ?? [],
  );
  const texts = splitMarkdown(text, discordTextLimit);
  let buttons = message.action === undefined ? undefined : [commandRow(message.action)];
  let posted = false;
  let failure: unknown;
  const lost = await postReply(
    { texts, files },
    {
      filesPerMessage: discordFilesPerMessage,
      bytesPerMessage: discordBytesPerMessage,
      logger,
      post: async (content, attached) => {
        const isEnd = texts.length === 0 || content === texts.at(-1);
        const components = isEnd ? buttons : undefined;
        try {
          await api.postMessage({ channelId, content, files: attached, components });
          posted = true;
          if (isEnd) buttons = undefined;
          return [];
        } catch (error) {
          failure = error;
          throw error;
        }
      },
    },
  );
  if (!posted && failure !== undefined) throw failure;
  return [...refused, ...lost];
}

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
    const { api, channelId, replyToMessageId, answer, logger } = this.#options;
    this.#answered = true;
    void answer?.dismiss();
    return new DiscordReplyStream(api, channelId, logger, replyToMessageId);
  }

  public async sendText(text: string, options?: SendOptions): Promise<void> {
    const { api, channelId, answer, logger } = this.#options;
    logger.info("Discord reply", { chars: text.length });
    const chunks = splitMarkdown(text, discordTextLimit);
    const components = options?.button === undefined ? undefined : [linkRow(options.button)];
    const replyToMessageId = this.#answered ? undefined : this.#options.replyToMessageId;
    this.#answered = true;
    if ((await answer?.text(chunks, components)) === true) return;
    if (options?.isPrivate === true) {
      await this.sendText("Choose `/web` from the menu of commands: you alone see its answer.");
      return;
    }
    for (const [index, content] of chunks.entries()) {
      await api.postMessage({
        channelId,
        content,
        ...(index === 0 ? { replyToMessageId } : {}),
        ...(index === chunks.length - 1 ? { components } : {}),
      });
    }
  }

  public async ask(
    question: Question,
    signal?: AbortSignal,
  ): Promise<readonly string[] | undefined> {
    const { questions, channelId, userId, answer } = this.#options;
    return await questions.ask(channelId, userId, question, signal, answer);
  }
}

class DiscordReplyStream extends DraftReplyStream {
  readonly #api: DiscordMessagingApi;
  readonly #channelId: string;
  readonly #replyToMessageId: string | undefined;
  /** Whether part of the final answer went: the first that does answers the person's message. */
  #answered = false;

  public constructor(
    api: DiscordMessagingApi,
    channelId: string,
    logger: Logger,
    replyToMessageId: string | undefined,
  ) {
    super(logger, "Discord", {
      text: discordTextLimit,
      filesPerMessage: discordFilesPerMessage,
      bytesPerMessage: discordBytesPerMessage,
      editIntervalMs,
    });
    this.#api = api;
    this.#channelId = channelId;
    this.#replyToMessageId = replyToMessageId;
  }

  public override async complete(
    text: string,
    attachments: readonly OutboundAttachment[] = [],
  ): Promise<readonly LostFile[]> {
    const upload = await prepareUpload(this.#api, this.#channelId, text, attachments);
    return [...upload.refused, ...(await super.complete(upload.text, upload.files))];
  }

  protected async postInitial(content: string): Promise<string> {
    const posting = this.#api.postMessage({
      channelId: this.#channelId,
      content,
      replyToMessageId: this.#replyToMessageId,
    });
    void this.#api.sendTyping(this.#channelId).catch(() => undefined);
    return await posting;
  }

  protected async post(
    content: string,
    files: readonly OutboundAttachment[],
  ): Promise<readonly LostFile[]> {
    await this.#api.postMessage({
      channelId: this.#channelId,
      content,
      files,
      replyToMessageId: this.#answered ? undefined : this.#replyToMessageId,
    });
    this.#answered = true;
    return [];
  }

  protected async update(messageId: string, content: string): Promise<void> {
    await this.#api.updateMessage({ channelId: this.#channelId, messageId, content });
  }

  protected async remove(messageId: string): Promise<void> {
    await this.#api.deleteMessage(this.#channelId, messageId);
  }

  protected renderProgress(block: string): string {
    return block;
  }
}

/** A button that runs a command where it stands. */
function commandRow({ label, command }: MessageCommandAction): DiscordActionRow {
  return buttonRow(
    new ButtonBuilder()
      .setCustomId(encodeCommandAction(command))
      .setLabel(label)
      .setStyle(ButtonStyle.Primary),
  );
}

function linkRow({ label, url }: ActionButton): DiscordActionRow {
  return buttonRow(new ButtonBuilder().setLabel(label).setURL(url).setStyle(ButtonStyle.Link));
}

function buttonRow(button: ButtonBuilder): DiscordActionRow {
  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(button);
}
