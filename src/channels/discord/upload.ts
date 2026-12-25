/**
 * What a reply can attach in a channel. A file Discord would refuse is left
 * out before anything is sent, since it would take its whole message down,
 * and is named under the text with the reason.
 */
import { stat } from "node:fs/promises";
import type { LostFile, OutboundAttachment } from "../../core/channel.js";
import { formatBytes } from "../../shared/text.js";
import type { DiscordMessagingApi } from "./api.js";

export const discordFilesPerMessage = 10;
/** Discord documents 25 MiB for a whole request; one file alone may be larger where the server's limit is. */
export const discordBytesPerMessage = 24 * 1_024 * 1_024;

export interface Upload {
  /** The text, saying under it what could not go. */
  readonly text: string;
  readonly files: readonly OutboundAttachment[];
  readonly refused: readonly LostFile[];
}

export async function prepareUpload(
  api: DiscordMessagingApi,
  channelId: string,
  text: string,
  files: readonly OutboundAttachment[],
): Promise<Upload> {
  if (files.length === 0) return { text, files, refused: [] };
  // Where the limit cannot be read, Discord's own answer decides.
  const limit = await api.fileLimit(channelId).catch(() => Number.POSITIVE_INFINITY);
  if (limit === undefined) {
    const names = files.map((file) => file.filename).join(", ");
    return {
      text: withNote(text, `Not attached: ${names}. I need the Attach Files permission here.`),
      files: [],
      refused: files.map(({ filename }) => ({
        filename,
        reason: "the bot lacks the Attach Files permission there",
      })),
    };
  }
  const problems = await Promise.all(files.map(async (file) => await problemOf(file, limit)));
  const refused = files.flatMap(({ filename }, index) => {
    const reason = problems[index];
    return reason === undefined ? [] : [{ filename, reason }];
  });
  const named = refused.map(({ filename, reason }) => `${filename} (${reason})`).join(", ");
  return {
    text: refused.length === 0 ? text : withNote(text, `Not attached: ${named}.`),
    files: files.filter((_, index) => problems[index] === undefined),
    refused,
  };
}

/** Why Discord would refuse the file. */
async function problemOf(file: OutboundAttachment, limit: number): Promise<string | undefined> {
  const size = await stat(file.path).then(
    (found) => found.size,
    () => undefined,
  );
  if (size === undefined) return "it could not be read";
  if (size === 0) return "it is empty";
  return size > limit
    ? `it is ${formatBytes(size)}, over the ${formatBytes(limit)} limit here`
    : undefined;
}

function withNote(text: string, note: string): string {
  return [text, `-# ${note}`].filter((part) => part.length > 0).join("\n\n");
}
