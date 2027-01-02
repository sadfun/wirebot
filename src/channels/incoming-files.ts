/**
 * The files of a message, brought to this computer for the agent, in a
 * directory of their own. One that cannot be is said in the message, and holds
 * up neither it nor the other files.
 */
import { createReadStream } from "node:fs";
import { mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";
import type { InboundAttachment } from "../core/channel.js";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { formatBytes } from "../shared/text.js";

/** How long a messenger may keep silent, before it answers and between two pieces of a file. */
const silenceMs = 30_000;
/** A file name takes 255 bytes on Linux, its number in front included. */
const nameByteLimit = 180;
const longestExtension = 16;

/** A file somebody sent, and where their messenger has it. */
export interface IncomingFile {
  readonly kind: InboundAttachment["kind"];
  /** What it is, for the agent and the person. */
  readonly description: string;
  /** Its name as the sender has it. */
  readonly name: string;
  /** As the messenger states it, which is only a claim. */
  readonly size?: number | undefined;
  /** Its address, or its path on this computer. It rejects where the file must not be fetched. */
  readonly locate: () => Promise<string>;
  readonly request?: RequestInit;
  /** Throws when what the messenger answers with is not the file. */
  readonly check?: (answer: Response) => void;
}

interface FileStore {
  /** Whose files they are, by its name for people. */
  readonly messenger: string;
  /** Each message's files go into a directory of their own in it. */
  readonly directory: string;
  /** How many bytes a file may have; as many as it has when absent. */
  readonly limit?: number;
  /** The bot's token, where it goes along with the request: it must not get into the log. */
  readonly secret?: string;
  readonly logger: Logger;
}

export interface SavedFiles {
  readonly attachments: readonly InboundAttachment[];
  /** What to say in the message of each file the agent does not get. */
  readonly notes: readonly string[];
}

/** Why a file did not come, in words for the agent and the person. */
export class FileProblem extends Error {}

export async function saveFiles(
  files: readonly IncomingFile[],
  store: FileStore,
): Promise<SavedFiles> {
  const directory = join(store.directory, crypto.randomUUID());
  const attachments: InboundAttachment[] = [];
  const notes: string[] = [];
  const saved = await Promise.allSettled(
    files.map(async (file, index) => await save(file, index, { ...store, directory })),
  );
  for (const [index, { kind, description }] of files.entries()) {
    const result = saved[index];
    if (result?.status === "fulfilled") {
      attachments.push({ kind, path: result.value, description });
      continue;
    }
    const error: unknown = result?.reason;
    const isKnown = error instanceof FileProblem;
    const cause = errorMessage((isKnown ? error.cause : undefined) ?? error);
    store.logger.warn(`Could not save a file from ${store.messenger}`, {
      description,
      error: store.secret === undefined ? cause : cause.replaceAll(store.secret, "<redacted>"),
    });
    const reason = isKnown ? error.message : "it could not be saved";
    notes.push(`[${description} was not attached: ${reason}.]`);
  }
  if (attachments.length === 0) await rm(directory, { recursive: true, force: true });
  return { attachments, notes };
}

async function save(
  file: IncomingFile,
  index: number,
  { messenger, directory, limit = Number.POSITIVE_INFINITY }: FileStore,
): Promise<string> {
  const tooLarge = new FileProblem(`it is larger than the ${formatBytes(limit)} limit`);
  if ((file.size ?? 0) > limit) throw tooLarge;
  // Outside the watch for silence: a server of one's own may fetch the file before it tells where it is.
  const source = await file.locate();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const number = String(index + 1).padStart(2, "0");
  const target = join(directory, `${number}-${localName(file.name, source)}`);

  // A big file may take its time, as long as it keeps coming.
  const silence = new AbortController();
  const watch = setTimeout(() => silence.abort(), silenceMs);
  const measured = async function* (pieces: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
    let received = 0;
    for await (const piece of pieces) {
      watch.refresh();
      received += piece.length;
      if (received > limit) throw tooLarge;
      yield piece;
    }
  };
  try {
    const bytes = isAbsolute(source)
      ? createReadStream(source)
      : await download(source, file, messenger, silence.signal);
    await writeFile(target, measured(bytes), { flag: "wx", mode: 0o600 });
    return target;
  } catch (error) {
    await unlink(target).catch(() => undefined);
    throw silence.signal.aborted ? new FileProblem(`${messenger} stopped sending it`) : error;
  } finally {
    clearTimeout(watch);
  }
}

async function download(
  address: string,
  { request, check }: IncomingFile,
  messenger: string,
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const answer = await fetch(address, { ...request, signal }).catch((cause: unknown) => {
    throw new FileProblem(`${messenger}'s file server did not answer`, { cause });
  });
  if (!answer.ok || answer.body === null) {
    throw new FileProblem(`${messenger}'s file server returned HTTP ${answer.status}`);
  }
  check?.(answer);
  return answer.body;
}

/**
 * The file's own name in any language, without what would trip up a path or a
 * terminal, end a quote or start another command in a shell: the name is the
 * sender's, the command around it the agent's. One without an extension takes
 * that of its source, as it says what the file is.
 */
function localName(given: string, source: string): string {
  const safe = basename(given.replaceAll("\\", "/"))
    .replaceAll(/[\p{C}\p{Zl}\p{Zp}/$`"'!;&|<>]+/gu, "_")
    .replace(/^[.\s]+/u, "")
    .trim();
  const name = safe.length === 0 ? "attachment" : safe;
  const own = extname(name);
  if (own.length > 1 && own.length <= longestExtension) {
    return `${shortened(name.slice(0, -own.length))}${own}`;
  }
  const sources = extname(source.replace(/[?#].*$/u, "")).replaceAll(/[^A-Za-z0-9.]/gu, "");
  return `${shortened(name)}${sources.slice(0, longestExtension)}`;
}

function shortened(name: string): string {
  const characters = [...name];
  while (Buffer.byteLength(characters.join("")) > nameByteLimit) characters.pop();
  return characters.join("");
}
