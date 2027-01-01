/**
 * The files of a Slack message, brought to this computer for the agent. One
 * that cannot be is said in the message, and holds up neither it nor the
 * other files.
 */
import { createWriteStream } from "node:fs";
import { rmdir, unlink } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { InboundAttachment } from "../../core/channel.js";
import { errorMessage } from "../../shared/errors.js";
import { insideNewFolder } from "../../shared/fs.js";
import type { Logger } from "../../shared/logger.js";
import type { SlackApi } from "./api.js";
import { describeSlackFile, slackAttachmentKind } from "./content.js";
import type { SlackFile } from "./message.js";

const sizeLimitMb = 100;
const sizeLimit = sizeLimitMb * 1_024 * 1_024;
/** How long Slack may keep silent, before it answers and between two pieces of a file. */
const silenceMs = 30_000;
/** A file name takes 255 bytes on Linux, its number in front included. */
const nameByteLimit = 180;
const longestExtension = 16;

interface FileSource {
  readonly api: Pick<SlackApi, "fileInfo">;
  readonly botToken: string;
  /** Made for these files. */
  readonly directory: string;
  readonly logger: Logger;
}

interface ReceivedFiles {
  readonly attachments: readonly InboundAttachment[];
  /** What to say in the message of a file the agent does not get. */
  readonly notes: readonly string[];
}

/** Why a file did not come, in words for the agent and the person. */
class SlackFileError extends Error {
  public constructor(reason: string) {
    super(reason);
    this.name = "SlackFileError";
  }
}

export async function receiveFiles(
  files: readonly SlackFile[],
  source: FileSource,
): Promise<ReceivedFiles> {
  if (files.length === 0) return { attachments: [], notes: [] };
  try {
    const received = await insideNewFolder(
      source.directory,
      async (folder) => await receiveInto(folder, files, source),
    );
    if (received.attachments.length === 0) await rmdir(source.directory).catch(() => undefined);
    return received;
  } catch (error) {
    source.logger.warn("Could not make a folder for Slack attachments", {
      error: errorMessage(error),
    });
    const reason = "Wirebot could not make a folder for it";
    return { attachments: [], notes: files.map((file) => notAttached(file, reason)) };
  }
}

async function receiveInto(
  folder: string,
  files: readonly SlackFile[],
  source: FileSource,
): Promise<ReceivedFiles> {
  const attachments: InboundAttachment[] = [];
  const notes: string[] = [];
  for (const [index, listed] of files.entries()) {
    try {
      const file = await described(listed, source.api);
      if (file.is_external === true) {
        notes.push(linkedFile(file));
        continue;
      }
      const name = await download(file, index, folder, source.botToken);
      attachments.push({
        kind: slackAttachmentKind(file),
        path: join(source.directory, name),
        description: describeSlackFile(file),
      });
    } catch (error) {
      source.logger.warn("Could not download Slack attachment", {
        description: describeSlackFile(listed),
        error: errorMessage(error).replaceAll(source.botToken, "<redacted>"),
      });
      const reason =
        error instanceof SlackFileError ? error.message : "Slack could not provide the file";
      notes.push(notAttached(listed, reason));
    }
  }
  return { attachments, notes };
}

function notAttached(file: SlackFile, reason: string): string {
  return `[${describeSlackFile(file)} was not attached: ${reason}.]`;
}

/** A file that came from another workspace arrives as an id to ask about. */
async function described(file: SlackFile, api: FileSource["api"]): Promise<SlackFile> {
  return file.file_access === "check_file_info" ? await api.fileInfo(file.id) : file;
}

const services: Readonly<Record<string, string>> = {
  gdrive: "Google Drive",
  dropbox: "Dropbox",
  onedrive: "OneDrive",
  box: "Box",
};

/** A file another service keeps: its address is not Slack's, so the bot's token never goes there. */
function linkedFile(file: SlackFile): string {
  const service = services[file.external_type ?? ""];
  const what = service === undefined ? "Linked file" : `${service} file`;
  return `[${what} "${file.title ?? file.name ?? "untitled"}": ${file.url_private ?? "no address"}]`;
}

/** Save a file in the folder; resolves with its name there. */
async function download(
  file: SlackFile,
  index: number,
  folder: string,
  botToken: string,
): Promise<string> {
  const url = file.url_private_download ?? file.url_private;
  if (url === undefined) throw new SlackFileError("Slack did not make the file downloadable");
  // The bot token travels in the Authorization header, so only send it to
  // Slack's own file hosts.
  if (!isSlackFileHost(url)) {
    throw new SlackFileError("its download URL does not point at Slack");
  }
  if ((file.size ?? 0) > sizeLimit) throw tooLarge();

  const name = `${String(index + 1).padStart(2, "0")}-${localName(file, url)}`;
  const target = join(folder, name);

  // A big file may take its time, as long as it keeps coming.
  const silence = new AbortController();
  const watch = setTimeout(() => silence.abort(), silenceMs);
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${botToken}` },
      signal: silence.signal,
    });
    await pipeline(
      Readable.from(fileBody(response, file)),
      measured(() => watch.refresh()),
      createWriteStream(target, { flags: "wx", mode: 0o600 }),
    );
    return name;
  } catch (error) {
    await unlink(target).catch(() => undefined);
    if (silence.signal.aborted) throw new SlackFileError("Slack stopped sending it");
    throw error;
  } finally {
    clearTimeout(watch);
  }
}

function fileBody(response: Response, file: SlackFile): ReadableStream<Uint8Array> {
  if (!response.ok || response.body === null) {
    throw new SlackFileError(`Slack's file server returned HTTP ${response.status}`);
  }
  // Without the files:read scope Slack redirects to an HTML sign-in page
  // instead of failing the request.
  const page = response.headers.get("content-type")?.toLowerCase().includes("text/html") === true;
  if (page && !isHtml(file)) {
    throw new SlackFileError(
      "Slack denied the download; check that the app has the files:read scope",
    );
  }
  return response.body;
}

/**
 * Slack's reported size is advisory; count the actual bytes so a mismatched
 * or missing size cannot exhaust the disk.
 */
function measured(arrived: () => void): Transform {
  let received = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback): void {
      arrived();
      received += chunk.length;
      if (received > sizeLimit) callback(tooLarge());
      else callback(null, chunk);
    },
  });
}

function tooLarge(): SlackFileError {
  return new SlackFileError(`it is larger than the ${sizeLimitMb} MB download limit`);
}

function isHtml(file: SlackFile): boolean {
  return (
    file.filetype === "html" ||
    file.mimetype?.toLowerCase().includes("html") === true ||
    /\.x?html?$/iu.test(file.name ?? "")
  );
}

function isSlackFileHost(url: string): boolean {
  try {
    const parsed = new URL(url);
    // The bot token rides in the Authorization header; never send it over
    // plaintext, even to a Slack hostname.
    if (parsed.protocol !== "https:") return false;
    const hostname = parsed.hostname;
    return (
      hostname === "slack.com" ||
      hostname.endsWith(".slack.com") ||
      hostname.endsWith(".slack-edge.com") ||
      hostname.endsWith(".slack-files.com")
    );
  } catch {
    return false;
  }
}

/** The file's own name in any language, without what would trip up a path or a terminal. */
function localName(file: SlackFile, url: string): string {
  const given = basename((file.name ?? file.title ?? "").replaceAll("\\", "/"))
    .replaceAll(/[\p{C}\p{Zl}\p{Zp}/]+/gu, "_")
    .replace(/^[.\s]+/u, "")
    .trim();
  const name = given.length === 0 ? "attachment" : given;
  const own = extname(name);
  if (own.length > 1 && own.length <= longestExtension) {
    return `${shortened(name.slice(0, -own.length))}${own}`;
  }
  const extension = extname(new URL(url).pathname).replaceAll(/[^A-Za-z0-9.]/g, "");
  return `${shortened(name)}${extension.slice(0, longestExtension)}`;
}

function shortened(name: string): string {
  const characters = [...name];
  while (Buffer.byteLength(characters.join("")) > nameByteLimit) characters.pop();
  return characters.join("");
}
