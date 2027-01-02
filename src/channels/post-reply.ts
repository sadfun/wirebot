/**
 * Posting a reply that may take several messages, its text and its files as
 * one: the files go with the last of the text, in the same message, as many as
 * the messenger's message takes. A message or a file that cannot go is said in
 * the chat, and holds up nothing else.
 */
import { stat } from "node:fs/promises";
import type { LostFile, OutboundAttachment } from "../core/channel.js";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";

export interface ReplyParts {
  /** The text, cut to what one message takes; none when the reply is its files alone. */
  readonly texts: readonly string[];
  readonly files: readonly OutboundAttachment[];
}

export interface ReplyPoster {
  /** How many files one message takes. */
  readonly filesPerMessage: number;
  /** How much they may weigh together, where the messenger limits it: a larger file goes alone. */
  readonly bytesPerMessage?: number | undefined;
  /**
   * Post one message: text, files, or both. It rejects when nothing was posted,
   * and resolves with the files it lost, which it has named in the chat.
   */
  post(text: string, files: readonly OutboundAttachment[]): Promise<readonly LostFile[]>;
  readonly logger: Logger;
}

/** Resolves with the files that did not go. */
export async function postReply(
  parts: ReplyParts,
  poster: ReplyPoster,
): Promise<readonly LostFile[]> {
  const batches = await batched(parts.files, poster);
  const messages = [
    ...parts.texts.slice(0, -1).map((text) => ({ text, files: [] })),
    ...(parts.texts.length === 0 && batches.length === 0
      ? []
      : [{ text: parts.texts.at(-1) ?? "", files: batches[0] ?? [] }]),
    ...batches.slice(1).map((files) => ({ text: "", files })),
  ];
  let lostTexts = 0;
  /** What the poster has named itself. */
  const named: LostFile[] = [];
  const lostFiles: LostFile[] = [];
  const goes = async (text: string, files: readonly OutboundAttachment[]): Promise<boolean> => {
    const lost = await posted(poster, text, files);
    named.push(...(lost ?? []));
    return lost !== undefined;
  };
  for (const { text, files } of messages) {
    if (await goes(text, files)) continue;
    // One file may have held up the rest of its message.
    if (text.length > 0 && (files.length === 0 || !(await goes(text, [])))) lostTexts += 1;
    for (const file of files) {
      const alone = text.length > 0 || files.length > 1;
      if (!alone || !(await goes("", [file]))) lostFiles.push({ filename: file.filename });
    }
  }
  const notice = lossNotice(lostTexts, lostFiles);
  if (notice.length > 0) await posted(poster, notice.join("\n"), []);
  return [...named, ...lostFiles];
}

/** What the chat is told of a reply's texts and files that did not go: a line for each reason. */
export function lossNotice(texts: number, files: readonly LostFile[]): readonly string[] {
  const parts = `${texts} part${texts === 1 ? "" : "s"}`;
  return [
    ...(texts === 0 ? [] : [`⚠️ ${parts} of the reply could not be delivered.`]),
    ...[...Map.groupBy(files, ({ reason }) => reason)].map(([reason, lost]) => {
      const names = lost.map(({ filename }) => filename).join(", ");
      return `⚠️ Could not attach ${names}${reason === undefined ? "" : `: ${reason}`}.`;
    }),
  ];
}

/** Post a message; the files it lost, or undefined when it did not go. */
async function posted(
  poster: ReplyPoster,
  text: string,
  files: readonly OutboundAttachment[],
): Promise<readonly LostFile[] | undefined> {
  try {
    return await poster.post(text, files);
  } catch (error) {
    poster.logger.warn("A part of a reply could not be posted", {
      files: files.map((file) => file.filename),
      error: errorMessage(error),
    });
    return undefined;
  }
}

/** The files in the order they came, as many to a message as it takes. */
async function batched(
  files: readonly OutboundAttachment[],
  {
    filesPerMessage,
    bytesPerMessage = Number.POSITIVE_INFINITY,
  }: Pick<ReplyPoster, "filesPerMessage" | "bytesPerMessage">,
): Promise<readonly (readonly OutboundAttachment[])[]> {
  const batches: OutboundAttachment[][] = [];
  let weight = 0;
  for (const file of files) {
    const size = await sizeOf(file);
    const batch = batches.at(-1);
    weight += size;
    if (batch === undefined || batch.length === filesPerMessage || weight > bytesPerMessage) {
      batches.push([file]);
      weight = size;
    } else {
      batch.push(file);
    }
  }
  return batches;
}

/** A file that cannot be read weighs nothing here: its message says what is wrong with it. */
async function sizeOf(file: OutboundAttachment): Promise<number> {
  return await stat(file.path).then(
    (found) => found.size,
    () => 0,
  );
}
