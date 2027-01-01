/** Saving the files of Discord's messages in a directory of the workspace, one directory a message. */
import { createWriteStream } from "node:fs";
import { rmdir, unlink } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Attachment, Message } from "discord.js";
import type { InboundAttachment } from "../../core/channel.js";
import { errorMessage } from "../../shared/errors.js";
import { insideNewFolder } from "../../shared/fs.js";
import type { Logger } from "../../shared/logger.js";
import { formatBytes } from "../../shared/text.js";
import { type Carrier, duration, fileName, isVoiceMessage, voiceMessageText } from "./message.js";

const sizeLimit = 100 * 1_024 * 1_024;
const downloadTimeoutMs = 120_000;
/** Where Discord keeps files. Their addresses are signed, so they are fetched without the bot's token. */
const fileHosts: ReadonlySet<string> = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

/** A file that came with a message, or with the one it forwards or replies to. */
export interface DiscordFile {
  readonly attachment: Attachment;
  /** Whether the sender attached it, not the author of a message they forward or reply to. */
  readonly isSenders: boolean;
  readonly kind: InboundAttachment["kind"];
  readonly description: string;
  /** How a message that says nothing but this file reads. */
  readonly placeholder: string;
}

export interface SavedFiles {
  readonly attachments: readonly InboundAttachment[];
  /** A line for each file that could not be saved. */
  readonly failures: readonly string[];
}

/** Why a file was not saved, in words for the person. */
class DownloadProblem extends Error {}

/** The files a message carries, those of a message it forwards among them. */
export function filesOf(message: Message, origin?: "Replied-to"): readonly DiscordFile[] {
  return [
    ...carriedFiles(message, origin),
    ...[...message.messageSnapshots.values()].flatMap((snapshot) =>
      carriedFiles(snapshot, "Forwarded"),
    ),
  ];
}

/** Save the files, each for itself: one that cannot be saved holds up no other. */
export async function saveFiles(
  files: readonly DiscordFile[],
  attachmentDirectory: string,
  logger: Logger,
): Promise<SavedFiles> {
  if (files.length === 0) return { attachments: [], failures: [] };
  const directory = join(attachmentDirectory, crypto.randomUUID());
  const attachments: InboundAttachment[] = [];
  const failures: string[] = [];
  const saving = async (folder: string): Promise<readonly PromiseSettledResult<string>[]> =>
    await Promise.allSettled(
      files.map(async ({ attachment }, index) => {
        const name = `${String(index + 1).padStart(2, "0")}-${safeName(attachment)}`;
        await download(attachment, join(folder, name));
        return join(directory, name);
      }),
    );
  // Where no folder can be made, as on a full disk, the message goes without its files.
  const saved = await insideNewFolder(directory, saving).catch((reason: unknown) =>
    files.map(() => ({ status: "rejected", reason }) as const),
  );
  for (const [index, result] of saved.entries()) {
    const file = files[index];
    if (file === undefined) continue;
    const { kind, description } = file;
    if (result.status === "fulfilled") {
      attachments.push({ kind, path: result.value, description });
      continue;
    }
    logger.warn("Could not download a Discord attachment", {
      description,
      error: errorMessage(result.reason),
    });
    const reason =
      result.reason instanceof DownloadProblem ? result.reason.message : "it could not be saved";
    failures.push(`[${description} was not attached: ${reason}.]`);
  }
  if (attachments.length === 0) await rmdir(directory).catch(() => undefined);
  return { attachments, failures };
}

function carriedFiles(
  carrier: Carrier,
  origin: "Forwarded" | "Replied-to" | undefined,
): readonly DiscordFile[] {
  const isSenders = origin === undefined;
  return [...carrier.attachments.values()].map((attachment) => {
    if (isVoiceMessage(carrier)) {
      const name = isSenders ? "Voice message" : `${origin} voice message`;
      return {
        attachment,
        isSenders,
        kind: "voice",
        description: `${name}${duration(attachment.duration, " (", ")")}`,
        placeholder: voiceMessageText(attachment),
      };
    }
    const details = [attachment.contentType, formatBytes(attachment.size)].filter(
      (detail) => detail !== null,
    );
    const name = `${fileName(attachment)} (${details.join(", ")})`;
    const description = isSenders ? name : `${origin} ${name}`;
    return {
      attachment,
      isSenders,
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

async function download(attachment: Attachment, target: string): Promise<void> {
  const url = new URL(attachment.url);
  if (url.protocol !== "https:" || !fileHosts.has(url.hostname)) {
    throw new DownloadProblem("its address is not Discord's");
  }
  if (attachment.size > sizeLimit) throw tooLarge();
  const body = await open(url);
  try {
    await pipeline(
      Readable.from(body),
      sizeGuard(),
      createWriteStream(target, { flags: "wx", mode: 0o600 }),
    );
  } catch (error) {
    await unlink(target).catch(() => undefined);
    if (error instanceof Error && error.name === "TimeoutError") throw tooSlow();
    throw error;
  }
}

async function open(url: URL): Promise<ReadableStream<Uint8Array>> {
  let response: Response;
  try {
    response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(downloadTimeoutMs),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") throw tooSlow();
    throw new DownloadProblem("Discord's file server did not answer");
  }
  if (!response.ok || response.body === null) {
    throw new DownloadProblem(`Discord's file server returned HTTP ${response.status}`);
  }
  return response.body;
}

/** The size a message states is only a claim: the bytes that come are counted. */
function sizeGuard(): Transform {
  let received = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback): void {
      received += chunk.length;
      if (received > sizeLimit) callback(tooLarge());
      else callback(null, chunk);
    },
  });
}

function tooLarge(): DownloadProblem {
  return new DownloadProblem(`it is larger than the ${formatBytes(sizeLimit)} limit`);
}

function tooSlow(): DownloadProblem {
  return new DownloadProblem(`its download took over ${downloadTimeoutMs / 1_000} seconds`);
}

function safeName(attachment: Attachment): string {
  const name = basename(fileName(attachment)).replaceAll(/[^A-Za-z0-9._-]/gu, "_");
  const named = name.length === 0 || name === "." || name === ".." ? "attachment" : name;
  // The end is kept, as the extension says what the file is.
  return named.length > 120 ? `${named.slice(0, 100)}${extname(named).slice(-20)}` : named;
}
