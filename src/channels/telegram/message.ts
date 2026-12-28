/**
 * A Telegram message, or the messages of an album, as text for an agent: the
 * sender's own words, what they reply to, and the files to fetch.
 */
import type { Message } from "grammy/types";
import { assertNever } from "../../shared/errors.js";
import { capitalize, truncate } from "../../shared/text.js";
import {
  addLivePhoto,
  addPhoto,
  addStandardFile,
  addSticker,
  animationName,
  audioName,
  type CarriedFiles,
  type ContextKind,
  safeFileName,
  type TelegramFileReference,
} from "./carried-files.js";
import { chatName, describeOrigin, messageActor } from "./names.js";
import { describeRichBlocks } from "./rich-blocks.js";
import {
  checklistSummary,
  cleanLines,
  contactSummary,
  gameSummary,
  indent,
  locationSummary,
  pollSummary,
  stickerSummary,
  venueSummary,
} from "./summaries.js";

export interface NormalizedTelegramMessage {
  /** The message itself: what the sender wrote or sent. */
  readonly text: string;
  /** The messages it replies to, quotes or references; empty when none. */
  readonly context: string;
  /** True when `text` is synthesized filler (a media placeholder), not user words. */
  readonly syntheticText: boolean;
  readonly files: readonly TelegramFileReference[];
}

/** What a message itself says and carries. */
interface Payload {
  readonly lines: readonly string[];
  /** A word on each photo, video or file. */
  readonly media: readonly string[];
  /** Whether the sender wrote anything with them. */
  readonly hasWords: boolean;
}

// Every key the describers of a message consume, plus routing and formatting
// metadata that carries no user content. Unknown keys — new Telegram features —
// surface through describeRemainder below.
// biome-ignore format: grouped several keys per line for scanability
const DESCRIBED_MESSAGE_KEYS = new Set([
  "message_id", "message_thread_id", "direct_messages_topic", "from", "sender_chat",
  "sender_boost_count", "sender_business_bot", "sender_tag", "receiver_user",
  "date", "guest_query_id", "business_connection_id", "chat",
  "forward_origin", "is_topic_message", "is_automatic_forward", "reply_to_message",
  "external_reply", "reference_messages", "quote", "reply_to_story",
  "reply_to_checklist_task_id", "reply_to_poll_option_id", "via_bot",
  "guest_bot_caller_user", "guest_bot_caller_chat", "edit_date", "has_protected_content",
  "is_from_offline", "is_paid_post", "media_group_id", "author_signature",
  "paid_star_count", "entities", "caption_entities", "link_preview_options", "effect_id",
  "reply_markup", "show_caption_above_media", "has_media_spoiler", "text", "caption",
  "rich_message", "animation", "audio", "document", "live_photo", "paid_media", "photo",
  "sticker", "story", "video", "video_note", "voice", "checklist", "contact", "dice",
  "game", "poll", "venue", "location", "forum_topic_created", "forum_topic_edited",
  "forum_topic_closed", "forum_topic_reopened", "general_forum_topic_hidden",
  "general_forum_topic_unhidden",
]);

export function isTelegramTopicLifecycleMessage(message: Message): boolean {
  return (
    message.forum_topic_created !== undefined ||
    message.forum_topic_edited !== undefined ||
    message.forum_topic_closed !== undefined ||
    message.forum_topic_reopened !== undefined ||
    message.general_forum_topic_hidden !== undefined ||
    message.general_forum_topic_unhidden !== undefined
  );
}

/** Whether a message tags the bot, or answers one of the bot's. */
export function callsBot(message: Message, botUsername: string): boolean {
  const { reply_to_message: answered } = message;
  // In a topic what answers no message answers the topic's opening, the bot's own in one it opened.
  const isReply =
    answered?.from?.username === botUsername && !isTelegramTopicLifecycleMessage(answered);
  if (isReply) return true;
  // Telegram usernames are [A-Za-z0-9_], so no regex escaping is needed.
  const tag = new RegExp(`(?<!\\w)@${botUsername}\\b`, "iu");
  const { lines } = describePayload(message, { files: [], fileIds: new Set() }, "current");
  return lines.some((line) => tag.test(line));
}

/** Read a message, or an album: its messages in order, one of which has the caption. */
export function normalizeTelegramMessage(
  messages: readonly [Message, ...Message[]],
  referenceMessages: readonly Message[] = [],
): NormalizedTelegramMessage {
  // An album's messages reply to one message, and are forwarded from one place.
  const [first] = messages;
  const state: CarriedFiles = { files: [], fileIds: new Set() };
  const context: string[] = [];
  for (const reference of referenceMessages) {
    if (isTelegramTopicLifecycleMessage(reference)) continue;
    context.push(`Referenced message from ${messageActor(reference)}:`);
    context.push(...indent(describeMessage(reference, state, "reference")));
  }
  context.push(...describeReplies(first, state));

  const payloads = messages.map((message) => describePayload(message, state, "current"));
  const media = payloads.flatMap((payload) => payload.media);
  const wordless = !payloads.some((payload) => payload.hasWords);
  const placeholder = wordless && media.length > 0 ? mediaLine(media) : undefined;
  const own = [
    ...forwarded(first),
    ...payloads.flatMap((payload) => payload.lines),
    placeholder,
    ...messages.flatMap(describeRemainder),
  ];
  const joined = cleanLines(own).join("\n").trim();
  const around = cleanLines(context).join("\n").trim();
  return {
    text: joined || "[Telegram message]",
    context: around,
    // Only a message that is nothing but its own media: a voice message replied to is not the sender's words.
    syntheticText: around.length === 0 && (joined.length === 0 || joined === placeholder),
    files: state.files,
  };
}

function mediaLine(media: readonly string[]): string {
  return `[${media.join(", ")}]`;
}

/** What a message says and carries; the media is named where there are no words. */
function payloadLines(
  message: Message,
  state: CarriedFiles,
  context: ContextKind,
): readonly string[] {
  const { lines, media, hasWords } = describePayload(message, state, context);
  return hasWords || media.length === 0 ? lines : [...lines, mediaLine(media)];
}

function describeMessage(message: Message, state: CarriedFiles, context: ContextKind): string[] {
  return cleanLines([
    ...forwarded(message),
    ...describeReplies(message, state),
    ...payloadLines(message, state, context),
    ...describeRemainder(message),
  ]);
}

function forwarded(message: Message): string[] {
  return message.forward_origin === undefined
    ? []
    : [`Forwarded from ${describeOrigin(message.forward_origin)}`];
}

/** What a message replies to, quotes or answers. */
function describeReplies(message: Message, state: CarriedFiles): string[] {
  const lines: string[] = [];
  if (
    message.reply_to_message !== undefined &&
    !isTelegramTopicLifecycleMessage(message.reply_to_message)
  ) {
    lines.push(`Replying to ${messageActor(message.reply_to_message)}:`);
    lines.push(...indent(describeMessage(message.reply_to_message, state, "reply")));
  }
  if (message.external_reply !== undefined) {
    lines.push(`External reply to ${describeOrigin(message.external_reply.origin)}:`);
    lines.push(
      ...indent(payloadLines(message.external_reply as unknown as Message, state, "external")),
    );
  }
  if (message.quote !== undefined) {
    lines.push(`Quote: ${message.quote.text}`);
  }
  if (message.reply_to_story !== undefined) {
    lines.push(
      `Replying to story #${message.reply_to_story.id} from ${chatName(message.reply_to_story.chat)}`,
    );
  }
  if (message.reply_to_checklist_task_id !== undefined) {
    lines.push(`Replying to checklist task #${message.reply_to_checklist_task_id}`);
  }
  if (message.reply_to_poll_option_id !== undefined) {
    lines.push(`Replying to poll option ${message.reply_to_poll_option_id}`);
  }
  return lines;
}

function describePayload(message: Message, state: CarriedFiles, context: ContextKind): Payload {
  const lines: string[] = [];
  const text = message.text?.trim();
  const caption = message.caption?.trim();
  if (text) lines.push(text);
  if (caption && caption !== text) lines.push(caption);
  const hasWords =
    (text !== undefined && text.length > 0) || (caption !== undefined && caption.length > 0);
  const media: string[] = [];

  if (message.rich_message !== undefined) {
    const rich = describeRichBlocks(message.rich_message.blocks, state, context);
    lines.push(...(rich.length > 0 ? rich : ["[Rich message]"]));
  }
  if (message.animation !== undefined) {
    addStandardFile(
      state,
      context,
      "animation",
      message.animation,
      animationName(message.animation),
    );
    media.push("Animation");
  }
  if (message.audio !== undefined) {
    addStandardFile(state, context, "audio", message.audio, audioName(message.audio));
    media.push(message.audio.title ? `Audio: ${message.audio.title}` : "Audio");
  }
  if (message.document !== undefined && message.animation === undefined) {
    addStandardFile(state, context, "document", message.document, "document.bin");
    media.push(
      message.document.file_name
        ? `Document: ${safeFileName(message.document.file_name, "document")}`
        : "Document",
    );
  }
  if (message.live_photo !== undefined) {
    addLivePhoto(state, context, message.live_photo, "live photo");
    media.push("Live photo");
  } else if (message.photo !== undefined) {
    addPhoto(state, context, "photo", message.photo);
    media.push("Photo");
  }
  if (message.paid_media !== undefined) {
    const paidParts = message.paid_media.paid_media.map((paid) => {
      switch (paid.type) {
        case "live_photo":
          addLivePhoto(state, context, paid.live_photo, "paid live photo");
          return "live photo";
        case "photo":
          addPhoto(state, context, "paid photo", paid.photo);
          return "photo";
        case "video":
          addStandardFile(state, context, "paid video", paid.video, "paid-video.mp4");
          return "video";
        case "preview":
          return "locked preview";
        default:
          return assertNever(paid);
      }
    });
    lines.push(`Paid media (${message.paid_media.star_count} Stars): ${paidParts.join(", ")}`);
  }
  if (message.sticker !== undefined) {
    addSticker(state, context, message.sticker, "sticker");
    lines.push(stickerSummary(message.sticker));
  }
  if (message.story !== undefined) {
    lines.push(`Forwarded story #${message.story.id} from ${chatName(message.story.chat)}`);
  }
  if (message.video !== undefined) {
    addStandardFile(state, context, "video", message.video, "video.mp4");
    media.push("Video");
  }
  if (message.video_note !== undefined) {
    addStandardFile(
      state,
      context,
      "video note",
      message.video_note,
      "video-note.mp4",
      "video/mp4",
    );
    media.push("Video note");
  }
  if (message.voice !== undefined) {
    addStandardFile(state, context, "voice message", message.voice, "voice.ogg", "audio/ogg", true);
    media.push("Voice message");
  }
  if (message.contact !== undefined) lines.push(contactSummary(message.contact));
  if (message.dice !== undefined) lines.push(`Dice: ${message.dice.emoji} = ${message.dice.value}`);
  if (message.location !== undefined && message.venue === undefined) {
    lines.push(locationSummary(message.location));
  }
  if (message.venue !== undefined) lines.push(venueSummary(message.venue));
  if (message.poll !== undefined) lines.push(...pollSummary(message.poll, state, context));
  if (message.checklist !== undefined) lines.push(...checklistSummary(message.checklist));
  if (message.game !== undefined) lines.push(...gameSummary(message.game, state, context));

  return { lines: cleanLines(lines), media, hasWords };
}

function describeRemainder(message: Message): string[] {
  const lines: string[] = [];
  const record = message as unknown as Record<string, unknown>;
  if (record.passport_data !== undefined) {
    lines.push("Telegram Passport data received (redacted).");
  }
  for (const [key, value] of Object.entries(record)) {
    if (lines.length >= 6) break;
    if (value === undefined || key === "passport_data" || DESCRIBED_MESSAGE_KEYS.has(key)) continue;
    const json = JSON.stringify(value, (nested, child: unknown) =>
      nested === "passport_data" ? undefined : child,
    );
    lines.push(truncate(`${capitalize(humanize(key))}${value === true ? "" : `: ${json}`}.`, 200));
  }
  return lines;
}

function humanize(value: string): string {
  return value.replaceAll("_", " ").replace(/\s+/g, " ").trim();
}
