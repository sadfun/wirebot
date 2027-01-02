/**
 * What the connector does with Discord's messages: the narrow port its
 * replies, questions and settings are written against, and that port over the
 * client. No mention in a text pings anyone, and no link unfolds.
 */
import {
  type ActionRowBuilder,
  AttachmentBuilder,
  type Client,
  DiscordAPIError,
  GuildPremiumTier,
  type MessageActionRowComponentBuilder,
  MessageFlags,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
} from "discord.js";
import type { OutboundAttachment } from "../../core/channel.js";

export type DiscordActionRow = ActionRowBuilder<MessageActionRowComponentBuilder>;

export interface DiscordPostOptions {
  readonly channelId: string;
  /** Empty for a message of files alone. */
  readonly content: string;
  readonly files?: readonly OutboundAttachment[];
  readonly components?: readonly DiscordActionRow[] | undefined;
  /** The message it answers, in the same channel. */
  readonly replyToMessageId?: string | undefined;
  /** Sent again with the same one after a lost answer, the message is not posted twice. */
  readonly nonce?: string;
  /** It comes without a notification: the chat is only marked unread. */
  readonly silent?: boolean;
}

export interface DiscordUpdateOptions {
  readonly channelId: string;
  readonly messageId: string;
  readonly content: string;
  readonly components?: readonly DiscordActionRow[];
}

export interface DiscordMessagingApi {
  postMessage(options: DiscordPostOptions): Promise<string>;
  updateMessage(options: DiscordUpdateOptions): Promise<void>;
  deleteMessage(channelId: string, messageId: string): Promise<void>;
  sendTyping(channelId: string): Promise<void>;
  /** How many bytes a file posted in the channel may have; undefined where the bot may not attach any. */
  fileLimit(channelId: string): Promise<number | undefined>;
}

const mebibyte = 1_024 * 1_024;

export function discordMessagingApi(client: Client): DiscordMessagingApi {
  const channel = async (channelId: string) => {
    const resolved = await client.channels.fetch(channelId);
    if (
      resolved === null ||
      !resolved.isTextBased() ||
      resolved.isVoiceBased() ||
      !resolved.isSendable()
    ) {
      throw new Error(`Discord channel ${channelId} is not text-sendable`);
    }
    return resolved;
  };
  // Mention suppression comes from the Client's allowedMentions default.
  return {
    postMessage: async (options) => {
      const { channelId, content, files, components, replyToMessageId, nonce, silent } = options;
      const target = await channel(channelId);
      const quiet = silent === true ? [MessageFlags.SuppressNotifications as const] : [];
      const send = async (messageReference: string | undefined): Promise<string> => {
        const sent = await target.send({
          content,
          flags: [MessageFlags.SuppressEmbeds, ...quiet],
          ...(files === undefined || files.length === 0
            ? {}
            : {
                files: files.map(
                  (file) => new AttachmentBuilder(file.path, { name: file.filename }),
                ),
              }),
          ...(components === undefined ? {} : { components }),
          ...(nonce === undefined ? {} : { nonce, enforceNonce: true }),
          ...(messageReference === undefined
            ? {}
            : { reply: { messageReference, failIfNotExists: false } }),
        });
        return sent.id;
      };
      try {
        return await send(replyToMessageId);
      } catch (error) {
        // Discord takes a reply only from a bot that may read the history; the words matter more.
        if (replyToMessageId === undefined || !isReplyRefusal(error)) throw error;
        return await send(undefined);
      }
    },
    updateMessage: async (options) => {
      const target = await channel(options.channelId);
      await target.messages.edit(options.messageId, {
        content: options.content,
        flags: MessageFlags.SuppressEmbeds,
        ...(options.components === undefined ? {} : { components: options.components }),
      });
    },
    deleteMessage: async (channelId, messageId) => {
      const target = await channel(channelId);
      await target.messages.delete(messageId);
    },
    sendTyping: async (channelId) => {
      const target = await channel(channelId);
      await target.sendTyping();
    },
    fileLimit: async (channelId) => {
      const target = await channel(channelId);
      const me = client.user;
      if (target.isDMBased() || me === null) return 20 * mebibyte;
      if (target.permissionsFor(me)?.has(PermissionFlagsBits.AttachFiles) === false) {
        return undefined;
      }
      return serverFileLimit(target.guild.premiumTier, new Set<string>(target.guild.features));
    },
  };
}

/** A server's limit grows with its boosts, or with a feature Discord gave it. */
function serverFileLimit(tier: GuildPremiumTier, features: ReadonlySet<string>): number {
  if (tier === GuildPremiumTier.Tier3 || features.has("MAX_FILE_SIZE_100_MB")) {
    return 100 * mebibyte;
  }
  if (tier === GuildPremiumTier.Tier2 || features.has("MAX_FILE_SIZE_50_MB")) {
    return 50 * mebibyte;
  }
  return 20 * mebibyte;
}

/** Whether Discord did not say no, and may yet take a message: one sent again with its nonce is no copy. */
export function isAway(error: unknown): boolean {
  return !(error instanceof DiscordAPIError);
}

function isReplyRefusal(error: unknown): boolean {
  return (
    error instanceof DiscordAPIError &&
    error.code === RESTJSONErrorCodes.CannotReplyWithoutPermissionToReadMessageHistory
  );
}
