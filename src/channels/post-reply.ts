/**
 * Posting a reply that may take several messages, its text and its files as
 * one: the files go with the last of the text, in the same message, as many as
 * the messenger's message takes. A message or a file that cannot go is said in
 * the chat, and holds up nothing else.
 */
import type { LostFile, OutboundAttachment } from "../core/channel.js";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { formatBytes } from "../shared/text.js";
import { splitMarkdown } from "./markdown.js";

export interface ReplyParts {
  /** Markdown; empty when the reply is its files alone. */
  readonly text: string;
  readonly files: readonly OutboundAttachment[];
}

export interface ReplyPoster {
  /** How much text one message takes. */
  readonly textLimit: number;
  /** How many files one message takes. */
  readonly filesPerMessage: number;
  /** How much they may weigh together, where the messenger limits it: a larger file goes alone. */
  readonly bytesPerMessage?: number;
  /**
   * Post one message: text, files, or both. It rejects when nothing was posted,
   * and resolves with the files it lost. `isEnd` is the message with the last of
   * the text, or with the first files when there is none, which buttons go under.
   */
  post(
    text: string,
    files: readonly OutboundAttachment[],
    isEnd: boolean,
  ): Promise<readonly LostFile[]>;
  readonly logger: Logger;
}

/** Resolves with the files that did not go; rejects when nothing at all did. */
export async function postReply(
  { text, files }: ReplyParts,
  poster: ReplyPoster,
): Promise<readonly LostFile[]> {
  if (text.length === 0 && files.length === 0) return [];
  const texts = splitMarkdown(text, poster.textLimit);
  const batches = batched(files, poster);
  const end = { text: texts.at(-1) ?? "", files: batches[0] ?? [] };
  const messages = [
    ...texts.slice(0, -1).map((part) => ({ text: part, files: [] })),
    end,
    ...batches.slice(1).map((batch) => ({ text: "", files: batch })),
  ];
  let isPosted = false;
  /** The end is due, and no message has gone as it. */
  let owesEnd = false;
  let failure: unknown;
  let lostTexts = 0;
  const lostFiles: LostFile[] = [];
  const goes = async (words: string, attached: readonly OutboundAttachment[]): Promise<boolean> => {
    try {
      const lost = await poster.post(words, attached, owesEnd);
      lostFiles.push(...lost);
      // Files alone that were all lost leave no message.
      if (words.length > 0 || lost.length < attached.length) {
        isPosted = true;
        owesEnd = false;
      }
      return true;
    } catch (error) {
      failure ??= error;
      poster.logger.warn("A part of a reply could not be posted", {
        files: attached.map((file) => file.filename),
        error: errorMessage(error),
      });
      return false;
    }
  };
  for (const message of messages) {
    if (message === end) owesEnd = true;
    if (await goes(message.text, message.files)) continue;
    // One file may have held up the rest of its message.
    const hasText = message.text.length > 0;
    if (hasText && (message.files.length === 0 || !(await goes(message.text, [])))) lostTexts += 1;
    for (const file of message.files) {
      const alone = hasText || message.files.length > 1;
      if (!alone || !(await goes("", [file]))) lostFiles.push({ filename: file.filename });
    }
  }
  // One that was lost whole is for whoever gave it to tell of.
  if (!isPosted && lostTexts > 0) throw failure;
  const notice = lossNotice(lostTexts, lostFiles);
  if (notice.length > 0) await goes(notice.join("\n"), []);
  if (!isPosted) throw failure;
  return lostFiles;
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

/** Why a file cannot go where those of up to `limit` bytes can; undefined when it can. */
export function problemOfSize(size: number, limit: number): string | undefined {
  if (size === 0) return "it is empty";
  return size > limit
    ? `it is ${formatBytes(size)}, over the ${formatBytes(limit)} limit here`
    : undefined;
}

/** The files in the order they came, as many to a message as it takes. */
function batched(
  files: readonly OutboundAttachment[],
  {
    filesPerMessage,
    bytesPerMessage = Number.POSITIVE_INFINITY,
  }: Pick<ReplyPoster, "filesPerMessage" | "bytesPerMessage">,
): readonly (readonly OutboundAttachment[])[] {
  const batches: OutboundAttachment[][] = [];
  let weight = 0;
  for (const file of files) {
    const batch = batches.at(-1);
    weight += file.size;
    if (batch === undefined || batch.length === filesPerMessage || weight > bytesPerMessage) {
      batches.push([file]);
      weight = file.size;
    } else {
      batch.push(file);
    }
  }
  return batches;
}
