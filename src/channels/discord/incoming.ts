/**
 * What a message to the bot brings the agent: its words, its files saved in
 * the workspace, the message it replies to with that one's files, and what
 * was said around it in a server.
 */
import { type Message, MessageType } from "discord.js";
import type { InboundMessage, MessageContext } from "../../core/channel.js";
import { type DiscordFile, filesOf, type SavedFiles, saveFiles } from "./file.js";
import { earlierTalk, type HistoryOptions } from "./history.js";
import { carriedText, discordDisplayName, thisBotName, wholeText, writtenText } from "./message.js";

export type IncomingContent = Required<
  Pick<InboundMessage, "text" | "syntheticText" | "attachments" | "context" | "earlier">
>;

export interface IncomingOptions extends HistoryOptions {
  readonly attachmentDirectory: string;
}

const bareMentionText = "[Mentioned you without a word]";

/** Read a message; `opensChat` when it starts a thread of its own. */
export async function readIncoming(
  message: Message,
  opensChat: boolean,
  options: IncomingOptions,
): Promise<IncomingContent> {
  const { botUserId, attachmentDirectory, logger } = options;
  const repliedTo = await repliedToMessage(message);
  const files = [
    ...filesOf(message),
    ...(repliedTo === undefined ? [] : filesOf(repliedTo, "Replied-to")),
  ];
  const [saved, earlier] = await Promise.all([
    saveFiles(files, attachmentDirectory, logger),
    message.inGuild() ? earlierTalk(message, opensChat, options) : undefined,
  ]);
  return {
    ...textOf(message, files, saved, botUserId),
    attachments: saved.attachments,
    context: {
      ...(repliedTo === undefined ? {} : replyContext(repliedTo, botUserId)),
      ...(earlier?.problem === undefined ? {} : { "discord.earlier": earlier.problem }),
    },
    earlier: earlier?.said ?? [],
  };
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
    ...saved.failures,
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
