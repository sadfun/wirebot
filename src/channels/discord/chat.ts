/**
 * The chats of Discord. A direct message is one conversation. In a server
 * each thread is one, so a message to the bot in a channel is answered in a
 * thread opened from it.
 */
import {
  type Channel,
  ChannelType,
  type Client,
  type Message,
  MessageFlags,
  PermissionFlagsBits,
} from "discord.js";
import type { Admission } from "../../core/access.js";
import type { ConversationAddress } from "../../core/channel.js";
import { ownerCommands } from "../../core/commands.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { compactTruncate } from "../../shared/text.js";
import { discordDeliveryTarget } from "./references.js";

/** Where a message is answered. */
export interface DiscordChat {
  readonly channelId: string;
  /** The message, when the chat is where it stands: Discord has no replies across channels. */
  readonly replyToMessageId?: string;
}

/** Where someone writes: in which server, and in its channel or thread, where the client knows it. */
export interface DiscordPlace {
  readonly guildId: string | null;
  readonly channel: Channel | null;
}

/** Whether someone may use the bot there: a person by themselves anywhere, or all in a server or a channel. */
export function isLetIn(
  admission: Admission,
  userId: string,
  { guildId, channel }: DiscordPlace,
): boolean {
  if (admission.owner === userId || admission.has("person", userId)) return true;
  if (guildId === null) return false;
  // A thread goes with its channel.
  const channelId = channel?.isThread() === true ? channel.parentId : channel?.id;
  return admission.has("server", guildId) || (!!channelId && admission.has("channel", channelId));
}

export const threadPermissions = [
  PermissionFlagsBits.CreatePublicThreads,
  PermissionFlagsBits.SendMessagesInThreads,
];

export function discordAddress(
  client: Client,
  channelId: string,
  isPrivate: boolean,
  personName: string,
): ConversationAddress {
  return {
    channel: "discord",
    key: discordChatKey(channelId),
    isPrivate,
    isGuest: false,
    deliveryTarget: discordDeliveryTarget(channelId),
    title: isPrivate ? personName : serverChatTitle(client, channelId),
  };
}

export function discordChatKey(channelId: string): string {
  return `discord:${channelId}`;
}

/** The channel, thread or direct chat a key names; undefined for a key of another kind. */
export function discordChannelOf(key: string): string | undefined {
  return /^discord:(\d{15,20})$/u.exec(key)?.[1];
}

export function discordThreadName(text: string): string {
  const firstLine =
    text
      .split("\n", 1)[0]
      ?.replaceAll(/[*_`~]/gu, "")
      .trim() ?? "";
  const subject = firstLine.length === 0 ? "New task" : compactTruncate(firstLine, 80);
  return compactTruncate(`Wirebot — ${subject}`, 100);
}

/**
 * The chat for a message to the bot, opened when there is none yet. Undefined
 * when it cannot be answered in one; the person is told why.
 */
export async function chatFor(
  message: Message,
  text: string,
  commandName: string | undefined,
  logger: Logger,
): Promise<DiscordChat | undefined> {
  const here = { channelId: message.channelId, replyToMessageId: message.id };
  if (!message.inGuild()) return here;
  if (message.channel.isThread()) {
    if (message.channel.sendable) return here;
    await explainThreads(message, logger);
    return undefined;
  }
  // These are only refused in a server, which takes no thread.
  if (commandName !== undefined && ownerCommands.has(commandName)) return here;
  const threadId = await openThread(message, text).catch((error: unknown) => {
    logger.warn("Could not create an isolated Discord thread", {
      channelId: message.channelId,
      error: errorMessage(error),
    });
    return undefined;
  });
  if (threadId !== undefined) return { channelId: threadId };
  await explainThreads(message, logger);
  return undefined;
}

/** What people call a server's channel or thread. */
function serverChatTitle(client: Client, channelId: string): string | undefined {
  const channel = client.channels.cache.get(channelId);
  if (channel === undefined || channel.isDMBased() || !("guild" in channel)) return undefined;
  const parent = channel.isThread() && channel.parent !== null ? ` › #${channel.parent.name}` : "";
  const name = channel.isThread() ? ` › ${channel.name}` : ` › #${channel.name}`;
  return `${channel.guild.name}${parent}${name}`;
}

/** The id of a thread the bot can answer in; undefined where the channel has none for it. */
async function openThread(message: Message<true>, text: string): Promise<string | undefined> {
  const { channel, client } = message;
  if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) {
    return undefined;
  }
  const existing = message.thread;
  if (existing === null && channel.permissionsFor(client.user)?.has(threadPermissions) !== true) {
    return undefined;
  }
  const thread =
    existing ??
    (await message.startThread({
      name: discordThreadName(text),
      reason: "Keep this Wirebot task isolated from the surrounding channel",
    }));
  return thread.sendable ? thread.id : undefined;
}

async function explainThreads(message: Message, logger: Logger): Promise<void> {
  const content =
    "I need a usable Discord thread to keep conversations apart. Grant Create Public Threads and Send Messages in Threads, or mention me inside an unlocked thread where I can reply.";
  const privateThread =
    message.channel.isThread() && message.channel.type === ChannelType.PrivateThread;
  const parent = message.channel.isThread() && !privateThread ? message.channel.parent : null;
  try {
    if (privateThread) {
      await message.author.send({
        content: `I can't answer in that private thread. ${content}`,
        flags: MessageFlags.SuppressEmbeds,
      });
    } else if (parent?.isTextBased() === true && !parent.isVoiceBased() && parent.isSendable()) {
      await parent.send({
        content: `I can't answer in <#${message.channelId}>. ${content}`,
        flags: MessageFlags.SuppressEmbeds,
      });
    } else {
      await message.reply({ content, flags: MessageFlags.SuppressEmbeds });
    }
  } catch (error) {
    logger.warn("Could not deliver Discord thread permission guidance", {
      channelId: message.channelId,
      error: errorMessage(error),
    });
  }
}
