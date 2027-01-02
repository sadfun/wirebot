/**
 * What a Slack message says, in plain words: its text with people by name,
 * what is forwarded with it or drawn under it, and its files.
 */
import { formatBytes } from "../../shared/text.js";
import { oneLine, type SlackDirectory } from "./directory.js";
import { mrkdwnToPlainText } from "./format.js";
import type { SlackAttachment, SlackFile, SlackMessage } from "./message.js";

/** A person or a channel in a text. Slack often leaves the channel's name out: `<#C0123|>`. */
const named = /<([@#])([A-Z0-9]+)(?:\|([^>]*))?>/gu;

export async function plainWords(text: string, directory: SlackDirectory): Promise<string> {
  const nameIn = async ([, sign, id = "", label = ""]: readonly string[]): Promise<string> => {
    if (sign === "@") return `@${await directory.personName(id)}`;
    return label === "" ? ((await directory.channelName(id)) ?? `#${id}`) : `#${label}`;
  };
  const names = new Map(
    await Promise.all(
      [...text.matchAll(named)].map(async (match) => [match[0], await nameIn(match)] as const),
    ),
  );
  return mrkdwnToPlainText(text.replaceAll(named, (tag) => names.get(tag) ?? tag)).trim();
}

/** Messages forwarded with this one and an app's cards under it; not the previews of its links. */
export function attachedTo(message: SlackMessage): readonly SlackAttachment[] {
  return (message.attachments ?? []).filter(
    ({ is_share: shared, is_msg_unfurl: quoted, from_url: from, original_url: original }) =>
      shared === true || quoted === true || (from === undefined && original === undefined),
  );
}

/** The words of a forwarded message or a card, with who wrote them where Slack says. */
export async function attachmentWords(
  attachment: SlackAttachment,
  directory: SlackDirectory,
): Promise<string> {
  const { pretext, title, text, fields = [], blocks, message_blocks: quoted } = attachment;
  const written = [
    pretext,
    title,
    text,
    ...fields.map((field) => [field.title, field.value].filter(Boolean).join(": ")),
  ].filter((part): part is string => part !== undefined && part.trim().length > 0);
  const words =
    written.length > 0
      ? written.join("\n")
      : blockWords(blocks ?? quoted) || (attachment.fallback ?? "");
  const said = [await plainWords(words, directory), ...(attachment.files ?? []).map(mediaWord)]
    .filter((part) => part.length > 0)
    .join(" ");
  const author = oneLine(attachment.author_subname ?? attachment.author_name ?? "");
  return author.length === 0 || said.length === 0 ? said : `${author}: ${said}`;
}

/** The text in an app's blocks, a line for each, for a message that has no text beside them. */
function blockWords(blocks: readonly unknown[] = []): string {
  return blocks
    .map((block) => oneLine(textsIn(block).join(" ")))
    .filter((line) => line.length > 0)
    .join("\n");
}

function textsIn(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.flatMap(textsIn);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, inner]) =>
    key === "text" && typeof inner === "string" ? [inner] : textsIn(inner),
  );
}

function mediaWord(file: SlackFile): string {
  const kind = slackAttachmentKind(file);
  if (kind === "voice") return "[voice message]";
  const word = kind === "image" ? "image" : file.mimetype?.startsWith("video/") ? "video" : "file";
  const name = file.name ?? file.title;
  return name === undefined ? `[${word}]` : `[${word}: ${name}]`;
}

export function describeSlackFile(file: SlackFile): string {
  const name = file.name ?? file.title ?? "attachment";
  const metadata = [
    file.mimetype,
    file.size === undefined ? undefined : formatBytes(file.size),
  ].filter((value): value is string => value !== undefined);
  return metadata.length === 0 ? name : `${name} (${metadata.join(", ")})`;
}

export function slackAttachmentKind(file: SlackFile): "image" | "file" | "voice" {
  if (file.subtype === "slack_audio") return "voice";
  const mimetype = file.mimetype ?? "";
  if (mimetype.startsWith("image/")) return "image";
  if (mimetype.startsWith("audio/")) return "voice";
  return "file";
}
