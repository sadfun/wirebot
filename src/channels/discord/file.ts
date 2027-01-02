/** The files of Discord's messages: what the agent is told of each, and where it is fetched. */
import type { Attachment, Message } from "discord.js";
import { formatBytes } from "../../shared/text.js";
import { FileProblem, type IncomingFile } from "../incoming-files.js";
import { type Carrier, duration, fileName, isVoiceMessage, voiceMessageText } from "./message.js";

export const sizeLimit = 100 * 1_024 * 1_024;
/** Where Discord keeps files. Their addresses are signed, so they are fetched without the bot's token. */
const fileHosts: ReadonlySet<string> = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

/** A file that came with a message, or with the one it forwards or replies to. */
export interface DiscordFile extends IncomingFile {
  /** Whether the sender attached it, not the author of a message they forward or reply to. */
  readonly isSenders: boolean;
  /** How a message that says nothing but this file reads. */
  readonly placeholder: string;
}

/** The files a message carries, those of a message it forwards among them. */
export function filesOf(message: Message, origin?: "Replied-to"): readonly DiscordFile[] {
  return [
    ...carriedFiles(message, origin),
    ...[...message.messageSnapshots.values()].flatMap((snapshot) =>
      carriedFiles(snapshot, "Forwarded"),
    ),
  ];
}

function carriedFiles(
  carrier: Carrier,
  origin: "Forwarded" | "Replied-to" | undefined,
): readonly DiscordFile[] {
  const isSenders = origin === undefined;
  return [...carrier.attachments.values()].map((attachment) => {
    const file = {
      isSenders,
      name: fileName(attachment),
      size: attachment.size,
      locate: async () => addressOf(attachment),
      request: { redirect: "error" },
    } as const;
    if (isVoiceMessage(carrier)) {
      const name = isSenders ? "Voice message" : `${origin} voice message`;
      return {
        ...file,
        kind: "voice",
        description: `${name}${duration(attachment.duration, " (", ")")}`,
        placeholder: voiceMessageText(attachment),
      };
    }
    const details = [attachment.contentType, formatBytes(attachment.size)].filter(
      (detail) => detail !== null,
    );
    const name = `${file.name} (${details.join(", ")})`;
    const description = isSenders ? name : `${origin} ${name}`;
    return {
      ...file,
      kind: isImage(attachment) ? "image" : "file",
      description,
      placeholder: `[Attached: ${description}]`,
    };
  });
}

function isImage({ contentType, name }: Attachment): boolean {
  return contentType === null
    ? /\.(?:png|jpe?g|gif|webp)$/iu.test(name)
    : contentType.startsWith("image/");
}

function addressOf({ url }: Attachment): string {
  const { protocol, hostname } = new URL(url);
  if (protocol !== "https:" || !fileHosts.has(hostname)) {
    throw new FileProblem("its address is not Discord's");
  }
  return url;
}
