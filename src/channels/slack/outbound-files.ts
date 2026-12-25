/**
 * A reply's files on their way into its message. Slack posts no message with
 * files: each is uploaded where only the bot sees it, and all of them are then
 * put on the message once it stands. So a file that fails takes neither the
 * text nor the other files with it, and what Slack will not put on the
 * message goes after it, as a person's upload does.
 */

import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { LostFile, OutboundAttachment } from "../../core/channel.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import {
  type LocalFile,
  type SlackApi,
  type SlackBody,
  type SlackPlace,
  slackErrorCode,
} from "./api.js";

/** A file in Slack that nobody but the bot has yet. */
interface UploadedFile extends LocalFile {
  readonly id: string;
}

export interface Uploads {
  readonly uploaded: readonly UploadedFile[];
  readonly failures: readonly LostFile[];
}

interface PostedMessage {
  readonly place: SlackPlace;
  readonly ts: string;
  readonly body: SlackBody;
}

const uploadsAtOnce = 3;
const largestFile = 1_024 * 1_024 * 1_024;
/** Finding the file that holds up the others stops here; those left go after the message. */
const attachDeadlineMs = 120_000;
const retryDelaysMs = [1_000, 2_000, 4_000];
/** What Slack may answer for a file it is still taking in. */
const notReady: ReadonlySet<string | undefined> = new Set([
  "file_not_found",
  "unable_to_share_files",
]);

const reasons: Readonly<Record<string, string>> = {
  blocked_file_type: "this workspace does not allow files of its type",
  file_type_not_allowed: "this workspace does not allow files of its type",
  slack_connect_blocked_file_type: "a shared channel does not allow files of its type",
  file_upload_quota_exceeded: "the workspace's file storage is full",
  file_uploads_disabled: "file uploads are off in this workspace",
  file_uploads_except_images_disabled: "this workspace allows images only",
};

/** The names of the files that did not go, each with why. */
export function failureText(failures: readonly LostFile[]): string {
  return failures
    .map(({ filename, reason }) => `⚠️ Could not attach ${filename}: ${reason}.`)
    .join("\n");
}

/** It never rejects: a file that fails is among the failures. */
export async function uploadPrivately(
  api: SlackApi,
  files: readonly OutboundAttachment[],
  logger: Logger,
): Promise<Uploads> {
  const uploaded: UploadedFile[] = [];
  const failures: LostFile[] = [];
  const outcomes = await fewAtOnce(files, async ({ path, filename }) => {
    const name = basename(filename).replaceAll(/[\r\n]/gu, "_") || "attachment";
    try {
      const file = await uploadable(path, name);
      const id = await upload(api, file);
      await api.completeUploads([{ id, title: name }]);
      return { ...file, id };
    } catch (error) {
      logger.warn("Slack attachment upload failed", { file: name, error: errorMessage(error) });
      return { filename: name, reason: reasonOf(error) };
    }
  });
  for (const outcome of outcomes) {
    if ("id" in outcome) uploaded.push(outcome);
    else failures.push(outcome);
  }
  return { uploaded, failures };
}

/**
 * Put uploaded files on a message, and what it does not take after it.
 * Returns the ids now on the message, and the files that went nowhere.
 */
export async function attachFiles(
  api: SlackApi,
  message: PostedMessage,
  files: readonly UploadedFile[],
  logger: Logger,
): Promise<Readonly<{ attached: readonly string[]; failures: readonly LostFile[] }>> {
  if (files.length === 0) return { attached: [], failures: [] };
  const { place, ts, body } = message;
  const put = async (list: readonly UploadedFile[]): Promise<void> => {
    const ids = list.map((file) => file.id);
    await onceReady(async () => await api.updateMessage(place.channel, ts, body, ids));
  };
  try {
    await put(files);
    return { attached: files.map((file) => file.id), failures: [] };
  } catch (error) {
    logger.warn("Slack did not attach the files to the reply", { error: errorMessage(error) });
    // Without an answer the files may be on the message after all: sent again, they would be there twice.
    if (slackErrorCode(error) === undefined) {
      const reason = reasonOf(error);
      return { attached: [], failures: files.map(({ filename }) => ({ filename, reason })) };
    }
  }

  // One file refused holds up all of them, and Slack does not say which it is.
  const deadline = Date.now() + attachDeadlineMs;
  const taken: UploadedFile[] = [];
  const refused: UploadedFile[] = [];
  for (const file of files) {
    const goes =
      files.length > 1 &&
      Date.now() < deadline &&
      (await put([...taken, file]).then(
        () => true,
        () => false,
      ));
    (goes ? taken : refused).push(file);
  }
  const failures = await postApart(api, place, refused, logger);
  await discard(api, refused, logger);
  return { attached: taken.map((file) => file.id), failures };
}

/** Delete uploaded files that no message shows. */
export async function discard(
  api: SlackApi,
  files: readonly UploadedFile[],
  logger: Logger,
): Promise<void> {
  await fewAtOnce(files, async ({ id, filename }) => {
    await api.deleteFile(id).catch((error: unknown) => {
      logger.debug("An unused Slack upload was not deleted", {
        file: filename,
        error: errorMessage(error),
      });
    });
  });
}

/** Files in a message of their own, or one by one when Slack refuses them together. */
async function postApart(
  api: SlackApi,
  place: SlackPlace,
  files: readonly LocalFile[],
  logger: Logger,
): Promise<readonly LostFile[]> {
  if (files.length === 0) return [];
  try {
    // An upload once completed cannot be completed again, so these are new ones.
    const uploads = await fewAtOnce(files, async (file) => ({
      id: await upload(api, file),
      title: file.filename,
    }));
    await api.completeUploads(uploads, place);
    return [];
  } catch (error) {
    logger.warn("Slack refused files after the reply", {
      files: files.map((file) => file.filename),
      error: errorMessage(error),
    });
    const [only] = files;
    if (files.length === 1 && only !== undefined) {
      return [{ filename: only.filename, reason: reasonOf(error) }];
    }
  }
  const failures: LostFile[] = [];
  for (const file of files) failures.push(...(await postApart(api, place, [file], logger)));
  return failures;
}

async function uploadable(path: string, filename: string): Promise<LocalFile> {
  const { size } = await stat(path).catch(() => {
    throw new Error("it could not be read");
  });
  if (size === 0) throw new Error("the file is empty");
  if (size > largestFile) throw new Error("it is over Slack's 1 GB limit");
  return { path, filename, size };
}

/** Send a file's bytes, once more when Slack did not say no: nobody sees the first try. */
async function upload(api: SlackApi, file: LocalFile): Promise<string> {
  try {
    return await api.uploadFile(file);
  } catch (error) {
    if (slackErrorCode(error) !== undefined) throw error;
    return await api.uploadFile(file);
  }
}

async function onceReady(work: () => Promise<void>): Promise<void> {
  for (const delay of retryDelaysMs) {
    try {
      await work();
      return;
    } catch (error) {
      if (!notReady.has(slackErrorCode(error))) throw error;
    }
    await sleep(delay);
  }
  await work();
}

function reasonOf(error: unknown): string {
  const code = slackErrorCode(error);
  if (code !== undefined) return reasons[code] ?? `Slack refused it (${code})`;
  if (error instanceof Error && error.name === "TimeoutError") return "the upload took too long";
  return errorMessage(error);
}

/** Work on a few items at a time; the results keep the items' order. */
async function fewAtOnce<T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>,
): Promise<readonly R[]> {
  const results: R[] = [];
  const queue = items.entries();
  await Promise.all(
    Array.from({ length: uploadsAtOnce }, async () => {
      for (const [index, item] of queue) results[index] = await work(item);
    }),
  );
  return results;
}
