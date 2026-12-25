/**
 * What the connector asks of Slack's Web API, as one narrow port, and the
 * client behind it. A call ends in good time: the client gives up on a slow
 * answer and tries a failed call a few times, not for half an hour.
 */
import { openAsBlob } from "node:fs";
import { LogLevel, WebClient } from "@slack/web-api";
import type { SlackBlock } from "./blocks.js";
import { cutToBytes, textByteLimit } from "./limits.js";
import type { SlackFile, SlackMessage } from "./message.js";

/** Where messages go: a channel or a direct chat, and the thread in it. */
export interface SlackPlace {
  readonly channel: string;
  readonly threadTs: string | undefined;
}

export interface SlackBody {
  /** The message as mrkdwn; beside blocks, what notifications and screen readers get. */
  readonly text: string;
  readonly blocks?: readonly SlackBlock[];
}

/** A file on this computer, on its way to Slack. */
export interface LocalFile {
  readonly path: string;
  readonly filename: string;
  readonly size: number;
}

export interface SlackApi {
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
  uploadFile(file: LocalFile): Promise<string>;
  /** Take in uploaded files: for the bot alone, or as a message of their own at `place`. */
  completeUploads(
    files: readonly Readonly<{ id: string; title: string }>[],
    place?: SlackPlace,
  ): Promise<void>;
  deleteFile(id: string): Promise<void>;
  fileInfo(id: string): Promise<SlackFile>;
  /** A thread's first message and its latest `limit` before `before`, oldest first. */
  threadMessages(
    channel: string,
    threadTs: string,
    before: string,
    limit: number,
  ): Promise<readonly SlackMessage[]>;
  /** A channel's latest `limit` messages before `before`, oldest first, without what is in threads. */
  channelMessages(channel: string, before: string, limit: number): Promise<readonly SlackMessage[]>;
}

const callTimeoutMs = 30_000;
const callRetries = 3;
/** Slack advises pages of at most 200 messages. */
const threadPage = 200;

export function slackWebClient(botToken: string): WebClient {
  return new WebClient(botToken, {
    logLevel: LogLevel.ERROR,
    timeout: callTimeoutMs,
    retryConfig: { retries: callRetries },
  });
}

export function webSlackApi(web: WebClient): SlackApi {
  return {
    async postMessage({ channel, threadTs }, body) {
      const { ts } = await web.chat.postMessage({
        channel,
        ...bodyArguments(body),
        unfurl_links: false,
        unfurl_media: false,
        ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
      });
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
    async threadMessages(channel, threadTs, before, limit) {
      let root: SlackMessage | undefined;
      let latest: SlackMessage[] = [];
      let cursor: string | undefined;
      do {
        // Slack lists a thread oldest first, so its end is on the last page.
        const page = await web.conversations.replies({
          channel,
          ts: threadTs,
          latest: before,
          inclusive: false,
          limit: threadPage,
          ...(cursor === undefined ? {} : { cursor }),
        });
        const messages = (page.messages ?? []) as readonly SlackMessage[];
        // Every page brings the first message again.
        root ??= messages.find((message) => message.ts === threadTs);
        latest = [...latest, ...messages.filter((message) => message.ts !== threadTs)].slice(
          -limit,
        );
        cursor = page.response_metadata?.next_cursor?.trim() || undefined;
      } while (cursor !== undefined);
      return root === undefined ? latest : [root, ...latest];
    },
    async channelMessages(channel, before, limit) {
      const page = await web.conversations.history({
        channel,
        latest: before,
        inclusive: false,
        limit,
      });
      return ((page.messages ?? []) as readonly SlackMessage[]).toReversed();
    },
  };
}

/** The error Slack's Web API answered with, such as `missing_scope`; none when it gave no answer. */
export function slackErrorCode(error: unknown): string | undefined {
  const data = (error as { readonly data?: { readonly error?: unknown } } | undefined)?.data;
  return typeof data?.error === "string" ? data.error : undefined;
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

function bodyArguments({ text, blocks }: SlackBody): { text: string; blocks?: SlackBlock[] } {
  return { text, ...(blocks === undefined ? {} : { blocks: [...blocks] }) };
}

/** A minute, and as long as the file takes at a slow 1 MB a second. */
function uploadTimeoutMs(bytes: number): number {
  return 60_000 + Math.ceil(bytes / 1_000);
}
