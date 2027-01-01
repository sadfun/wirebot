/**
 * Slack's messages as they come in events: which of them are to the bot and
 * where they are answered, which are commands, and which are the bot's own.
 */
import type { InboundCommand } from "../../core/channel.js";
import { commandName } from "../../core/commands.js";
import type { SlackPlace } from "./api.js";

/** Subset of a Slack file object relevant to attachment handling. */
export interface SlackFile {
  readonly id: string;
  readonly name?: string;
  readonly title?: string;
  readonly mimetype?: string;
  readonly filetype?: string;
  readonly size?: number;
  readonly subtype?: string;
  readonly url_private?: string;
  readonly url_private_download?: string;
  /** `check_file_info`: only `files.info` describes it, as for a file from another workspace. */
  readonly file_access?: string;
  /** Kept by another service, such as Google Drive: Slack has only its address. */
  readonly is_external?: boolean;
  readonly external_type?: string;
}

/** What Slack shows under a message: a forwarded message, a link's preview, or an app's own card. */
export interface SlackAttachment {
  readonly is_share?: boolean;
  readonly is_msg_unfurl?: boolean;
  readonly from_url?: string;
  readonly original_url?: string;
  readonly author_name?: string;
  readonly author_subname?: string;
  readonly pretext?: string;
  readonly title?: string;
  readonly text?: string;
  readonly fallback?: string;
  readonly fields?: readonly Readonly<{ title?: string; value?: string }>[];
  readonly files?: readonly SlackFile[];
  readonly blocks?: readonly unknown[];
  readonly message_blocks?: readonly unknown[];
}

/** Subset of a Slack message. */
export interface SlackMessage {
  readonly subtype?: string;
  readonly user?: string;
  readonly bot_id?: string;
  readonly text?: string;
  readonly ts: string;
  readonly thread_ts?: string;
  readonly files?: readonly SlackFile[];
  readonly attachments?: readonly SlackAttachment[];
  readonly edited?: unknown;
}

type SlackChannelKind = "im" | "channel" | "group" | "mpim";

/** Subset of a Slack Events API `message` event relevant to the bridge. */
export interface SlackMessageEvent extends SlackMessage {
  readonly type: "message" | "app_mention";
  readonly channel: string;
  readonly channel_type: SlackChannelKind;
}

/** An Events API event of any type; one of a message changed or deleted holds the message. */
export interface SlackEvent extends Partial<SlackMessage> {
  readonly type: string;
  readonly message?: SlackMessage;
  readonly previous_message?: SlackMessage;
  /** Of `channel_id_changed`, as when a private channel is shared with another workspace. */
  readonly old_channel_id?: string;
  readonly new_channel_id?: string;
}

/** Who the bot is in Slack, as a person and as an app: its own messages carry either. */
export interface BotIdentity {
  readonly userId: string;
  readonly botId: string | undefined;
}

/** Slack's own bot, which Slack does not call one. */
export const slackbot = "USLACKBOT";

const personSubtypes: ReadonlySet<string | undefined> = new Set([
  undefined,
  "file_share",
  "thread_broadcast",
]);

/** A mention, with the name some clients write beside the id. */
const mention = /<@([A-Z0-9]+)(?:\|[^>]*)?>/gu;

/** Where a message is, a new one of a channel being the start of its thread. */
export function conversationOf(event: SlackMessageEvent): SlackPlace {
  const threadTs = event.channel_type === "im" ? undefined : (event.thread_ts ?? event.ts);
  return { channel: event.channel, threadTs };
}

/** Slack's ids of direct chats start with D. A channel's name cannot tell: one may be called "directmessage". */
export function isDirectChat(channel: string): boolean {
  return channel.startsWith("D");
}

/**
 * Whether a message is to the bot. In a direct chat every one is. In channels
 * and group DMs it needs a mention, also in a thread the bot already answered
 * in, so that people can talk there. The one exception is `awaited`: it
 * answers a question the bot has asked its sender.
 */
export function isForBot(event: SlackMessageEvent, botUserId: string, awaited: boolean): boolean {
  if (!isFromPerson(event, botUserId)) return false;
  return event.channel_type === "im" || awaited || mentions(event, botUserId);
}

/** The bot's own message, or its edit or deletion of one: each comes back, every few seconds while it streams. */
export function isBotsOwn(event: SlackEvent, bot: BotIdentity): boolean {
  if (event.type !== "message") return false;
  const message = event.message ?? event.previous_message ?? event;
  return (
    message.user === bot.userId || (message.bot_id !== undefined && message.bot_id === bot.botId)
  );
}

function isFromPerson(message: SlackMessage, botUserId: string): boolean {
  return (
    personSubtypes.has(message.subtype) &&
    message.bot_id === undefined &&
    message.user !== undefined &&
    ![botUserId, slackbot].includes(message.user)
  );
}

function mentions(message: SlackMessage, userId: string): boolean {
  return mentionedIn(message.text ?? "").includes(userId);
}

/** A text without the mentions that call the bot. */
export function withoutMentionOf(userId: string, text: string): string {
  return text.replaceAll(new RegExp(`[ \\t]*<@${userId}(?:\\|[^>]*)?>[ \\t]*`, "gu"), " ").trim();
}

/** The people a text mentions, by id. */
export function mentionedIn(text: string): readonly string[] {
  return [...text.matchAll(mention)].flatMap(([, id]) => (id === undefined ? [] : [id]));
}

export function replaceMentions(text: string, name: (userId: string) => string): string {
  return text.replaceAll(mention, (_match, id: string) => name(id));
}

/**
 * Parse a command out of a message's words: `/name args`. Slack swallows a
 * leading slash in its composer, so this one came after a mention. A word
 * without its slash is no command.
 */
export function parseSlackCommand(text: string): InboundCommand | undefined {
  const match = new RegExp(`^/(${commandName})(?:\\s+([\\s\\S]*))?$`, "i").exec(text.trim());
  const name = match?.[1];
  return name === undefined
    ? undefined
    : { name: name.toLowerCase(), args: match?.[2]?.trimStart() ?? "" };
}
