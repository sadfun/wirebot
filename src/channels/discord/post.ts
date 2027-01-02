/** Posting in one channel of Discord: a reply's files go with the last of its text, and buttons under it. */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  DiscordAPIError,
  type MessageActionRowComponentBuilder,
  SnowflakeUtil,
} from "discord.js";
import type {
  ActionButton,
  LostFile,
  MessageCommandAction,
  OutboundAttachment,
} from "../../core/channel.js";
import type { Logger } from "../../shared/logger.js";
import { formatBytes } from "../../shared/text.js";
import { encodeCommandAction } from "../command-actions.js";
import { answerPauses, patiently } from "../patience.js";
import { lossNotice, postReply } from "../post-reply.js";
import type { DiscordActionRow, DiscordMessagingApi } from "./api.js";

export const discordTextLimit = 2_000;
const filesPerMessage = 10;
/** Discord documents 25 MiB for a whole request; one file alone may be larger where the server's limit is. */
const bytesPerMessage = 24 * 1_024 * 1_024;

interface JudgedFiles {
  readonly files: readonly OutboundAttachment[];
  readonly refused: readonly LostFile[];
}

export class DiscordPoster {
  readonly #api: DiscordMessagingApi;
  readonly #channelId: string;
  readonly #logger: Logger;
  readonly #pauses = answerPauses();
  /** The person's message, until one of the bot's has answered it. */
  #unanswered: string | undefined;

  public constructor(
    api: DiscordMessagingApi,
    channelId: string,
    logger: Logger,
    replyToMessageId?: string,
  ) {
    this.#api = api;
    this.#channelId = channelId;
    this.#logger = logger;
    this.#unanswered = replyToMessageId;
  }

  /**
   * Post a text with its files, and buttons under their end. It rejects when
   * nothing was posted, and resolves with the files that did not go.
   */
  public async post(
    text: string,
    attachments: readonly OutboundAttachment[] = [],
    buttons?: readonly DiscordActionRow[],
  ): Promise<readonly LostFile[]> {
    const { files, refused } = await this.judge(attachments);
    const lost = await postReply(
      {
        text: [text, ...lossNotice(0, refused)].filter((part) => part.length > 0).join("\n\n"),
        files,
      },
      {
        textLimit: discordTextLimit,
        filesPerMessage,
        bytesPerMessage,
        post: async (content, attached, isEnd) => {
          const message = {
            channelId: this.#channelId,
            content,
            files: attached,
            components: isEnd ? buttons : undefined,
            replyToMessageId: this.#unanswered,
            nonce: SnowflakeUtil.generate().toString(),
          };
          await patiently(
            async () => await this.#api.postMessage(message),
            (error) => !(error instanceof DiscordAPIError),
            this.#pauses,
          );
          this.#unanswered = undefined;
          return [];
        },
        logger: this.#logger,
      },
    );
    return [...refused, ...lost];
  }

  /**
   * The files that can go. One Discord would refuse is left out before anything
   * is sent, since it would take its whole message down.
   */
  private async judge(attachments: readonly OutboundAttachment[]): Promise<JudgedFiles> {
    const files: OutboundAttachment[] = [];
    const refused: LostFile[] = [];
    if (attachments.length === 0) return { files, refused };
    // Where the limit cannot be read, Discord's own answer decides.
    const limit = await this.#api.fileLimit(this.#channelId).catch(() => Number.POSITIVE_INFINITY);
    for (const file of attachments) {
      const reason = problemOf(file.size, limit);
      if (reason === undefined) files.push(file);
      else refused.push({ filename: file.filename, reason });
    }
    return { files, refused };
  }
}

/** Why Discord would refuse a file; `limit` is undefined where the bot may attach none. */
function problemOf(size: number, limit: number | undefined): string | undefined {
  if (limit === undefined) return "the bot lacks the Attach Files permission in this channel";
  if (size === 0) return "it is empty";
  return size > limit
    ? `it is ${formatBytes(size)}, over the ${formatBytes(limit)} limit here`
    : undefined;
}

/** A button that runs a command where it stands. */
export function commandRow({ label, command }: MessageCommandAction): DiscordActionRow {
  return buttonRow(
    new ButtonBuilder()
      .setCustomId(encodeCommandAction(command))
      .setLabel(label)
      .setStyle(ButtonStyle.Primary),
  );
}

/** The button of a text that opens a page. */
export function linkRow({ label, url }: ActionButton): DiscordActionRow {
  return buttonRow(new ButtonBuilder().setLabel(label).setURL(url).setStyle(ButtonStyle.Link));
}

function buttonRow(button: ButtonBuilder): DiscordActionRow {
  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(button);
}
