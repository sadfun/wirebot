/**
 * What a message to the bot brings the agent: its words, its files saved in
 * the workspace, the message it replies to with that one's files, and
 * Discord's ids of it.
 */
import { type Message, MessageType } from "discord.js";
import type { InboundMessage, MessageContext } from "../../core/channel.js";
import type { Logger } from "../../shared/logger.js";
import { type SavedFiles, saveFiles } from "../incoming-files.js";
import { nativeIds } from "../native-ids.js";
import { type DiscordFile, filesOf, sizeLimit } from "./file.js";
import { carriedText, discordDisplayName, thisBotName, wholeText, writtenText } from "./message.js";

export type IncomingContent = Required<
  Pick<InboundMessage, "text" | "syntheticText" | "attachments" | "context">
>;

export interface IncomingOptions {
  readonly botUserId: string;
  readonly attachmentDirectory: string;
  readonly logger: Logger;
}

const bareMentionText = "[Mentioned you without a word]";

export async function readIncoming(
  message: Message,
  { botUserId, attachmentDirectory, logger }: IncomingOptions,
): Promise<IncomingContent> {
  const repliedTo = await repliedToMessage(message);
  const files = [
    ...filesOf(message),
    ...(repliedTo === undefined ? [] : filesOf(repliedTo, "Replied-to")),
  ];
  const saved = await saveFiles(files, {
    messenger: "Discord",
    directory: attachmentDirectory,
    limit: sizeLimit,
    logger,
  });
  return {
    ...textOf(message, files, saved, botUserId),
    attachments: saved.attachments,
    context: repliedTo === undefined ? {} : replyContext(repliedTo, botUserId),
  };
}

/** Where the message is in Discord's API, which an agent may call itself; `answeredIn` is the chat Wirebot answers in. */
export function messageIds(message: Message, answeredIn: string): MessageContext {
  const opened =
    answeredIn === message.channelId
      ? ""
      : `; Wirebot answers in the thread ${answeredIn} it opened from it`;
  return nativeIds(
    "discord",
    [
      ["guild_id", message.guildId],
      ["channel_id", message.channelId],
      ["message_id", message.id],
      ["author.id", message.author.id],
    ],
    opened,
  );
}

function textOf(
  message: Message,
  files: readonly DiscordFile[],
  saved: SavedFiles,
  botUserId: string,
): Pick<IncomingContent, "text" | "syntheticText"> {
  const text = [
    writtenText(message, botUserId),
    carriedText(message, botUserId),
    // Said of the files that did not come, so no filler: a transcript goes beside it, not in its place.
    ...saved.notes,
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");
  if (text.length > 0) return { text, syntheticText: false };
  return {
    text: placeholder(files),
    // A recording that somebody else made is not what the sender says.
    syntheticText: files.every((file) => file.isSenders || file.kind !== "voice"),
  };
}

/** The message a reply answers. It came with the reply, so Discord is hardly ever asked; it may be gone. */
async function repliedToMessage(message: Message): Promise<Message | undefined> {
  if (message.type !== MessageType.Reply) return undefined;
  return await message.fetchReference().catch(() => undefined);
}

function replyContext(repliedTo: Message, botUserId: string): MessageContext {
  const said = wholeText(repliedTo, botUserId);
  if (said.length === 0) return {};
  const author = repliedTo.author.id === botUserId ? thisBotName : discordDisplayName(repliedTo);
  return { "discord.reply": `The message replies to this one from ${author}:\n${said}` };
}

/** What a message without a word reads like: the files its sender attached, or a bare mention. */
function placeholder(files: readonly DiscordFile[]): string {
  const own = files.filter((file) => file.isSenders).map((file) => file.placeholder);
  return own.length === 0 ? bareMentionText : own.join("\n");
}
