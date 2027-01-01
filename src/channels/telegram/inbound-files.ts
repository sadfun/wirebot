/** Fetching the files people send, into the workspace where an agent reads them. */
import { constants, createWriteStream } from "node:fs";
import { chmod, copyFile, unlink } from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Api } from "grammy";
import type { InboundAttachment } from "../../core/channel.js";
import { errorMessage } from "../../shared/errors.js";
import { insideNewFolder } from "../../shared/fs.js";
import type { Logger } from "../../shared/logger.js";
import { describeTelegramFile, type TelegramFileReference } from "./carried-files.js";
import { isTelegramCloud } from "./limits.js";

const cloudDownloadLimit = 20 * 1_024 * 1_024;
/** A file that has not come by then is given up, so that the message with it is not. */
const downloadTimeoutMs = 5 * 60_000;

/** Where files are fetched from, and the directory each message's go under. */
export interface FileSource {
  readonly api: Api;
  readonly apiRoot: string;
  readonly botToken: string;
  readonly directory: string;
}

export interface SettledFiles {
  readonly attachments: readonly InboundAttachment[];
  /** A note for the agent on each file that could not be fetched. */
  readonly failures: readonly string[];
}

type Download =
  | { readonly attachment: InboundAttachment }
  /** The note the agent gets in the file's place. */
  | { readonly failure: string };

/**
 * Fetch the files of a message or an album into a new folder; resolves once
 * each has come or failed, and keeps their order.
 */
export async function fetchFiles(
  files: readonly TelegramFileReference[],
  source: FileSource,
  logger: Logger,
): Promise<SettledFiles> {
  const directory = join(source.directory, crypto.randomUUID());
  const downloads = await insideNewFolder(
    directory,
    async (folder) =>
      await Promise.all(
        files.map(async (file, index) => await fetchFile(file, index, folder, source, logger)),
      ),
  ).catch((error: unknown): Download[] => {
    logger.warn("Could not make a folder for Telegram attachments", { error: errorMessage(error) });
    return files.map((file) => notAttached(file, "Wirebot could not make a folder for it"));
  });
  return {
    attachments: downloads.flatMap((done) =>
      // By its own address: the one it was written by is for as long as its folder was open.
      "attachment" in done
        ? [{ ...done.attachment, path: join(directory, basename(done.attachment.path)) }]
        : [],
    ),
    failures: downloads.flatMap((done) => ("failure" in done ? [done.failure] : [])),
  };
}

async function fetchFile(
  file: TelegramFileReference,
  index: number,
  folder: string,
  source: FileSource,
  logger: Logger,
): Promise<Download> {
  const description = describeTelegramFile(file);
  try {
    const path = await downloadTelegramFile(file, source, folder, index);
    const kind = file.nativeImage ? "image" : file.voiceMessage === true ? "voice" : "file";
    return { attachment: { kind, path, description } };
  } catch (error) {
    logger.warn("Could not download Telegram attachment", {
      description,
      error: errorMessage(error).replaceAll(source.botToken, "<redacted>"),
    });
    return notAttached(
      file,
      error instanceof TelegramFileDownloadError
        ? error.userMessage
        : "Telegram could not download it; the cloud Bot API's 20 MB limit may apply",
    );
  }
}

function notAttached(file: TelegramFileReference, reason: string): { readonly failure: string } {
  return { failure: `[${describeTelegramFile(file)} was not attached: ${reason}.]` };
}

class TelegramFileDownloadError extends Error {
  public readonly userMessage: string;

  public constructor(message: string, userMessage: string) {
    super(message);
    this.name = "TelegramFileDownloadError";
    this.userMessage = userMessage;
  }
}

async function downloadTelegramFile(
  reference: TelegramFileReference,
  source: FileSource,
  folder: string,
  index: number,
): Promise<string> {
  if (isTelegramCloud(source.apiRoot) && (reference.size ?? 0) > cloudDownloadLimit) {
    throw new TelegramFileDownloadError(
      `${reference.description} exceeds Telegram's cloud download limit`,
      "it is larger than Telegram's 20 MB cloud Bot API download limit; a local Bot API server is required",
    );
  }

  const file = await source.api.getFile(reference.fileId);
  if (file.file_path === undefined) {
    throw new TelegramFileDownloadError(
      `Telegram did not return a path for ${reference.description}`,
      "Telegram did not make the file downloadable",
    );
  }

  const target = join(
    folder,
    `${String(index + 1).padStart(2, "0")}-${safeName(reference.suggestedName, file.file_path)}`,
  );

  if (isAbsolute(file.file_path)) {
    await copyFile(file.file_path, target, constants.COPYFILE_EXCL);
    await chmod(target, 0o600);
    return target;
  }

  const url = telegramFileUrl(source, file.file_path);
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(downloadTimeoutMs) });
  } catch {
    throw new TelegramFileDownloadError(
      `The download request for ${reference.description} failed`,
      "Telegram's file download request failed",
    );
  }
  if (!response.ok || response.body === null) {
    throw new TelegramFileDownloadError(
      `Telegram returned HTTP ${response.status} for ${reference.description}`,
      `Telegram's file server returned HTTP ${response.status}`,
    );
  }

  try {
    await pipeline(
      Readable.from(response.body),
      createWriteStream(target, { flags: "wx", mode: 0o600 }),
    );
    return target;
  } catch (error) {
    await unlink(target).catch(() => undefined);
    throw new TelegramFileDownloadError(errorMessage(error), "its download broke off");
  }
}

function safeName(suggestedName: string, filePath: string): string {
  const suggested = basename(suggestedName).replaceAll(/[^A-Za-z0-9._-]/g, "_");
  const fallbackExtension = extname(filePath).replaceAll(/[^A-Za-z0-9.]/g, "");
  const name =
    suggested.length === 0 || suggested === "." || suggested === ".." ? "attachment" : suggested;
  const withExtension =
    extname(name).length === 0 && fallbackExtension.length > 0
      ? `${name}${fallbackExtension}`
      : name;
  return withExtension.slice(-120);
}

/** Where a file is fetched from, by the path getFile gave. The bot's token is in it: it is for Wirebot alone. */
export function telegramFileUrl(
  { apiRoot, botToken }: Pick<FileSource, "apiRoot" | "botToken">,
  filePath: string,
): string {
  return `${apiRoot}/file/bot${botToken}/${filePath.split("/").map(encodeURIComponent).join("/")}`;
}
