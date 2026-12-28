/**
 * Reading a Discord message: whether it is to the bot, the command it is, and
 * its words, among them those of what it carries that is not plain text.
 */
import {
  type Attachment,
  type Component,
  type ContainerComponent,
  cleanContent,
  type Embed,
  type Message,
  MessageFlags,
  type MessageSnapshot,
  MessageType,
  type SectionComponent,
  type TextDisplayComponent,
} from "discord.js";
import type { InboundCommand } from "../../core/channel.js";
import { agentCommandName, commandName } from "../../core/commands.js";
import { formatBytes } from "../../shared/text.js";

/** Whose the bot's own messages are, where the agent reads them among others. */
export const thisBotName = "Wirebot (this bot)";

/** A message, or the copy of one inside a forward. */
export type Carrier = Message | MessageSnapshot;

/** What people write to each other: no system notice, no bot's or webhook's post. */
export function isFromPerson(message: Message): boolean {
  return (
    !message.channel.isVoiceBased() &&
    !message.author.bot &&
    message.webhookId === null &&
    (message.type === MessageType.Default || message.type === MessageType.Reply)
  );
}

/**
 * Whether a person's message is to the bot: a direct message, a mention, a
 * reply to one of the bot's, or anything in a thread the bot opened.
 */
export function isToBot(message: Message, botUserId: string): boolean {
  if (!isFromPerson(message)) return false;
  return (
    message.channel.isDMBased() ||
    message.mentions.users.has(botUserId) ||
    botRoles(message, botUserId).length > 0 ||
    message.mentions.repliedUser?.id === botUserId ||
    (message.channel.isThread() && message.channel.ownerId === botUserId)
  );
}

/** A command typed as text: `/name args`, or with `!`, which no composer takes for its own. */
export function parseDiscordCommand(text: string): InboundCommand | undefined {
  const match = new RegExp(`^[/!](${commandName})(?:\\s+([\\s\\S]*))?$`, "iu").exec(text.trim());
  const name = match?.[1]?.toLowerCase();
  if (name === undefined) return undefined;
  const args = match?.[2]?.trim() ?? "";
  // The menu's `/agent compact`, typed out.
  return (name === agentCommandName ? agentCommand(args) : undefined) ?? { name, args };
}

/** The provider's own command that `/agent` runs, written with its slash or without. */
export function agentCommand(typed: string): InboundCommand | undefined {
  const written = typed.trim().replace(/^[/!]/u, "");
  const match = new RegExp(`^(${commandName})(?:\\s+(.*))?$`, "isu").exec(written);
  const name = match?.[1]?.toLowerCase();
  return name === undefined ? undefined : { name, args: match?.[2]?.trim() ?? "" };
}

/** What the message's author wrote, the bot's mention left out and names in place of ids. */
export function writtenText(message: Message, botUserId: string): string {
  return shownText(message, message, botUserId);
}

/** What a message carries beside its text and files, in words: a forwarded message, stickers, a poll. */
export function carriedText(message: Message, botUserId: string): string {
  const forwarded = [...message.messageSnapshots.values()].map((snapshot) =>
    [
      "[Forwarded Discord message]",
      // Discord does not say who wrote it, or where the bot is not.
      shownText(snapshot, message, botUserId),
      ...stickerNames(snapshot),
    ]
      .filter((line) => line.length > 0)
      .join("\n"),
  );
  return [...forwarded, ...stickerNames(message), ...pollText(message)].join("\n");
}

/** Everything a message says, its files by name: how it reads to somebody going through the chat. */
export function wholeText(message: Message, botUserId: string): string {
  const files = [message, ...message.messageSnapshots.values()].flatMap((carrier) =>
    [...carrier.attachments.values()].map((attachment) =>
      isVoiceMessage(carrier)
        ? voiceMessageText(attachment)
        : `[${fileName(attachment)}, ${formatBytes(attachment.size)}]`,
    ),
  );
  return [writtenText(message, botUserId), carriedText(message, botUserId), ...files]
    .filter((part) => part.length > 0)
    .join("\n");
}

/** Whether the message carries anything but text, so that its text is no command. */
export function carriesMedia(message: Message): boolean {
  return (
    message.attachments.size > 0 ||
    message.messageSnapshots.size > 0 ||
    message.stickers.size > 0 ||
    message.poll !== null
  );
}

export function discordDisplayName(message: Message): string {
  return message.member?.displayName ?? message.author.displayName;
}

export function isVoiceMessage(message: Carrier): boolean {
  return message.flags.has(MessageFlags.IsVoiceMessage);
}

export function voiceMessageText(attachment: Attachment): string {
  return `[Voice message${duration(attachment.duration, ", ", "")}]`;
}

/** A voice message's length, `0:42`, between the texts given; nothing when Discord does not say it. */
export function duration(seconds: number | null, before: string, after: string): string {
  if (seconds === null) return "";
  const whole = Math.round(seconds);
  return `${before}${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}${after}`;
}

/** The name a file had: Discord keeps it as the title when it had to change the name. */
export function fileName(attachment: Attachment): string {
  const { name, title } = attachment;
  if (title === null || title.length === 0) return name;
  const extension = /\.[A-Za-z0-9]+$/u.exec(name)?.[0] ?? "";
  return title.toLowerCase().endsWith(extension.toLowerCase()) ? title : `${title}${extension}`;
}

/** A message's text, or for a bot's post without one, what its embeds and layout show. */
function shownText(carrier: Carrier, message: Message, botUserId: string): string {
  const written = withoutMentions(carrier.content, message, botUserId);
  const shown =
    written.length > 0
      ? written
      : [...carrier.embeds.flatMap(embedText), ...carrier.components.flatMap(layoutText)].join(
          "\n",
        );
  return cleanContent(shown, message.channel).trim();
}

/** The roles in the message that are the bot's own: the `@` menu offers it beside the bot, by the same name. */
function botRoles(message: Message, botUserId: string): readonly string[] {
  return [...message.mentions.roles.values()]
    .filter((role) => role.tags?.botId === botUserId)
    .map((role) => role.id);
}

function withoutMentions(content: string, message: Message, botUserId: string): string {
  const mentions = [
    `<@${botUserId}>`,
    `<@!${botUserId}>`,
    ...botRoles(message, botUserId).map((role) => `<@&${role}>`),
  ];
  return mentions
    .reduce((text, mention) => text.replaceAll(mention, " "), content)
    .replaceAll(/[ \t]{2,}/gu, " ")
    .trim();
}

function stickerNames(message: Carrier): readonly string[] {
  return [...message.stickers.values()].map((sticker) => `[sticker: ${sticker.name}]`);
}

function pollText(message: Message): readonly string[] {
  if (message.poll === null) return [];
  const answers = [...message.poll.answers.values()].flatMap((answer) =>
    answer.partial || answer.text === null ? [] : [answer.text],
  );
  return [`[poll: ${message.poll.question.text ?? ""} — ${answers.join(" / ")}]`];
}

function embedText(embed: Embed): readonly string[] {
  return [
    embed.author?.name,
    embed.title,
    embed.description,
    ...embed.fields.map((field) => `${field.name}: ${field.value}`),
    embed.url,
  ].filter((line): line is string => line !== undefined && line !== null && line.length > 0);
}

/** The texts of a message laid out with components, which has no content of its own. */
function layoutText(
  component: Component | ContainerComponent | SectionComponent | TextDisplayComponent,
): readonly string[] {
  if ("content" in component) return [component.content];
  if ("components" in component) return component.components.flatMap(layoutText);
  return [];
}
