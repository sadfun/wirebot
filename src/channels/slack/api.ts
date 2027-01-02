/**
 * What the connector asks of Slack's Web API, as one narrow port, and the
 * client behind it. A call ends in good time: the client gives up on a slow
 * answer and tries a failed call a few times, not for half an hour.
 */
import { openAsBlob } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { KnownBlock } from "@slack/types";
import { LogLevel, WebClient } from "@slack/web-api";
import type { OutboundAttachment } from "../../core/channel.js";
import { errorMessage } from "../../shared/errors.js";
import { neverLeft } from "../patience.js";
import { cutToBytes, textByteLimit } from "./limits.js";
import type { SlackFile } from "./message.js";

/** Where messages go: a channel or a direct chat, and the thread in it. */
export interface SlackPlace {
  readonly channel: string;
  readonly threadTs: string | undefined;
}

export interface SlackBody {
  /** The message as mrkdwn; beside blocks, what notifications and screen readers get. */
  readonly text: string;
  readonly blocks?: readonly KnownBlock[];
}

export interface SlackApi {
  /** Resolves when Slack answers, and leaves nothing in any chat. */
  ping(): Promise<void>;
  /** Post a message and return its `ts`. */
  postMessage(place: SlackPlace, body: SlackBody): Promise<string>;
  /** Replace a message, and with `fileIds` its whole list of files. */
  updateMessage(
    channel: string,
    ts: string,
    body: SlackBody,
    fileIds?: readonly string[],
  ): Promise<void>;
  deleteMessage(channel: string, ts: string): Promise<void>;
  /** Post what only one person sees. */
  postEphemeral(place: SlackPlace, userId: string, body: SlackBody): Promise<void>;
  /** Send a file's bytes and return its id. Nobody has it until `completeUploads`. */
  uploadFile(file: OutboundAttachment): Promise<string>;
  /** Take in uploaded files: for the bot alone, or as a message of their own at `place`. */
  completeUploads(
    files: readonly Readonly<{ id: string; title: string }>[],
    place?: SlackPlace,
  ): Promise<void>;
  deleteFile(id: string): Promise<void>;
  fileInfo(id: string): Promise<SlackFile>;
}

const callTimeoutMs = 30_000;
const callRetries = 3;

export function slackWebClient(botToken: string, retries = callRetries): WebClient {
  return new WebClient(botToken, {
    logLevel: LogLevel.ERROR,
    timeout: callTimeoutMs,
    retryConfig: { retries },
  });
}

/** `posting` makes its calls once each: what became of a message is asked of every try. */
export function webSlackApi(web: WebClient, posting: WebClient): SlackApi {
  return {
    async ping() {
      await web.auth.test();
    },
    async postMessage({ channel, threadTs }, body) {
      const { ts } = await tried(
        async () =>
          await posting.chat.postMessage({
            channel,
            ...bodyArguments(body),
            unfurl_links: false,
            unfurl_media: false,
            ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
          }),
      );
      if (ts === undefined) {
        throw new Error("Slack did not return a timestamp for the posted message");
      }
      return ts;
    },
    async updateMessage(channel, ts, body, fileIds) {
      await web.chat.update({
        channel,
        ts,
        ...bodyArguments({ ...body, text: cutToBytes(body.text, textByteLimit) }),
        ...(fileIds === undefined ? {} : { file_ids: [...fileIds] }),
      });
    },
    async deleteMessage(channel, ts) {
      await web.chat.delete({ channel, ts });
    },
    async postEphemeral({ channel, threadTs }, user, body) {
      await web.chat.postEphemeral({
        channel,
        user,
        ...bodyArguments(body),
        ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
      });
    },
    async uploadFile({ path, filename, size }) {
      const { upload_url: url, file_id: id } = await web.files.getUploadURLExternal({
        filename,
        length: size,
      });
      if (url === undefined || id === undefined) {
        throw new Error("Slack gave no address to upload the file to");
      }
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: await openAsBlob(path),
        signal: AbortSignal.timeout(uploadTimeoutMs(size)),
      });
      if (!response.ok) throw new Error(`Slack's file server returned HTTP ${response.status}`);
      return id;
    },
    async completeUploads([first, ...rest], place) {
      if (first === undefined) return;
      const files: [typeof first, ...(typeof first)[]] = [first, ...rest];
      if (place === undefined) await web.files.completeUploadExternal({ files });
      else if (place.threadTs === undefined) {
        await web.files.completeUploadExternal({ files, channel_id: place.channel });
      } else {
        await web.files.completeUploadExternal({
          files,
          channel_id: place.channel,
          thread_ts: place.threadTs,
        });
      }
    },
    async deleteFile(file) {
      await web.files.delete({ file });
    },
    async fileInfo(id) {
      const { file } = await web.files.info({ file: id });
      if (file === undefined) throw new Error("Slack did not describe the file");
      return { ...file, id } as SlackFile;
    },
  };
}

/** The error Slack's Web API answered with, such as `missing_scope`; none when it gave no answer. */
export function slackErrorCode(error: unknown): string | undefined {
  const data = (error as { readonly data?: { readonly error?: unknown } } | undefined)?.data;
  return typeof data?.error === "string" ? data.error : undefined;
}

/** What Slack answers in a trouble of its own before it has taken a message. */
const untaken: ReadonlySet<unknown> = new Set(["request_timeout", "service_unavailable"]);
/** The same when it may have taken it. */
const unsure: ReadonlySet<unknown> = new Set(["fatal_error", "internal_error"]);

/** Whether Slack said no, and would again. */
export function isRefusal(error: unknown): boolean {
  const code = slackErrorCode(error);
  return code !== undefined && !untaken.has(code) && !unsure.has(code);
}

/**
 * Whether Slack surely did not take a message, and may later. Where it may have
 * taken it, a few tries were enough: each one more may be a copy.
 */
export function isAway(error: unknown): boolean {
  const { statusCode, cause } = error as {
    readonly statusCode?: unknown;
    readonly cause?: unknown;
  };
  const isBusy = statusCode === 503 || /rate limit/u.test(errorMessage(error));
  return isBusy || untaken.has(slackErrorCode(error)) || neverLeft(cause);
}

/** Post as often as the client tries its other calls. Of several failures, one after which the message may be there counts. */
async function tried<T>(post: () => Promise<T>): Promise<T> {
  let doubtful: unknown;
  for (let left = callRetries, pauseMs = 1_000; ; left -= 1, pauseMs *= 2) {
    try {
      return await post();
    } catch (error) {
      if (!isAway(error)) doubtful ??= error;
      if (isRefusal(error)) throw error;
      if (left === 0) throw doubtful ?? error;
    }
    await sleep(pauseMs);
  }
}

const refusedForItsForm: ReadonlySet<string | undefined> = new Set([
  "invalid_arguments",
  "invalid_blocks",
  "invalid_blocks_format",
  "msg_blocks_too_long",
  "msg_too_long",
]);

/** Whether Slack refused a message for how it is written, so that a plainer one may go. */
export function isFormRefused(error: unknown): boolean {
  return refusedForItsForm.has(slackErrorCode(error));
}

function bodyArguments({ text, blocks }: SlackBody): { text: string; blocks?: KnownBlock[] } {
  return { text, ...(blocks === undefined ? {} : { blocks: [...blocks] }) };
}

/** A minute, and as long as the file takes at a slow 1 MB a second. */
function uploadTimeoutMs(bytes: number): number {
  return 60_000 + Math.ceil(bytes / 1_000);
}
