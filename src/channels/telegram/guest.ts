/**
 * Answering a guest: somebody who calls the bot in a chat it is not in. Telegram
 * gives such a call one message, which later text edits, and it can carry no
 * files of the bot's.
 */
import type { Api } from "grammy";
import type { InputMessageContent, InputRichMessageWithoutUpload } from "grammy/types";
import type {
  LostFile,
  MessageResponder,
  OutboundAttachment,
  OutboundStream,
  ProgressSnapshot,
} from "../../core/channel.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { truncate } from "../../shared/text.js";
import { DraftThrottle } from "../draft-throttle.js";
import { formatThinkingBlock } from "../progress.js";
import { safeFileName } from "./carried-files.js";
import { plainTextLimit } from "./classic.js";
import { withoutImages } from "./markdown.js";

/** What a guest's inline message shows, and the plain text it shows where Telegram refuses that. */
interface GuestContent {
  readonly rich: InputRichMessageWithoutUpload;
  readonly plain: string;
}

/** Text as the agent wrote it: Markdown. */
function guestMarkdown(text: string): GuestContent {
  return { rich: { markdown: withoutImages(text.slice(0, 8_000)) }, plain: text };
}

/** The guest's one message: what is shown first answers the call, and the rest edits that. */
class GuestMessage {
  readonly #api: Api;
  readonly #guestQueryId: string;
  #inlineMessageId: string | undefined;
  /** What it shows, as plain text. */
  #shown = "";
  #last: Promise<void> = Promise.resolve();

  public constructor(api: Api, guestQueryId: string) {
    this.#api = api;
    this.#guestQueryId = guestQueryId;
  }

  /** Change what it shows, which `next` is told, once the changes before are made. */
  public async show(next: (shown: string) => GuestContent): Promise<void> {
    const change = this.#last.then(async () => await this.put(next(this.#shown)));
    this.#last = change.catch(() => undefined);
    await change;
  }

  private async put({ rich, plain }: GuestContent): Promise<void> {
    if (plain === this.#shown) return;
    try {
      await this.send({ rich_message: rich }, rich);
    } catch {
      const text = truncate(plain, plainTextLimit);
      await this.send({ message_text: text }, text);
    }
    this.#shown = plain;
  }

  private async send(
    answer: InputMessageContent,
    edit: InputRichMessageWithoutUpload | string,
  ): Promise<void> {
    if (this.#inlineMessageId !== undefined) {
      await this.#api.editMessageTextInline(this.#inlineMessageId, edit);
      return;
    }
    const sent = await this.#api.answerGuestQuery(this.#guestQueryId, {
      type: "article",
      id: crypto.randomUUID().replaceAll("-", ""),
      title: "Wirebot",
      input_message_content: answer,
    });
    this.#inlineMessageId = sent.inline_message_id;
  }
}

export class TelegramGuestResponder implements MessageResponder {
  readonly #message: GuestMessage;
  readonly #logger: Logger;

  public constructor(api: Api, guestQueryId: string, logger: Logger) {
    this.#message = new GuestMessage(api, guestQueryId);
    this.#logger = logger;
  }

  public createStream(): OutboundStream {
    return new TelegramGuestReplyStream(this.#message, this.#logger);
  }

  /** Under what the message shows, such as an error under the reply. */
  public async sendText(text: string): Promise<void> {
    await this.#message.show((shown) =>
      guestMarkdown(shown.length === 0 ? text : `${shown}\n\n${text}`),
    );
  }

  /** The guest's one message can take no answer. */
  public ask(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
}

class TelegramGuestReplyStream implements OutboundStream {
  readonly #message: GuestMessage;
  readonly #drafts: DraftThrottle;
  #progress: ProgressSnapshot = { actions: [], plan: [] };

  public constructor(message: GuestMessage, logger: Logger) {
    this.#message = message;
    this.#drafts = new DraftThrottle(
      1_000,
      async () => await message.show(() => this.preview()),
      (error) => {
        logger.debug("Telegram guest progress could not be shown", { error: errorMessage(error) });
      },
    );
  }

  public show(progress: ProgressSnapshot): void {
    this.#progress = progress;
    this.#drafts.schedule();
  }

  public async complete(
    text: string,
    attachments: readonly OutboundAttachment[] = [],
  ): Promise<readonly LostFile[]> {
    await this.#drafts.stop();
    const names = attachments.map(({ filename }) => safeFileName(filename, "attachment"));
    const note =
      names.length === 0
        ? ""
        : `Generated files can only be attached in a direct chat with this bot: ${names.join(", ")}`;
    await this.#message.show(() => guestMarkdown([note, text].filter(Boolean).join("\n\n")));
    return attachments.map(({ filename }) => ({
      filename,
      reason: "files only go to a chat the bot is in",
    }));
  }

  /**
   * The work so far in a quote, a paragraph a line since Telegram's Markdown would join the
   * lines, then the reply as it comes. Neither is Markdown yet, and a command's file names are
   * no links.
   */
  private preview(): GuestContent {
    const { answer = "" } = this.#progress;
    const progress = formatThinkingBlock(this.#progress, false);
    const quote = {
      type: "blockquote" as const,
      blocks: progress
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => ({ type: "paragraph" as const, text: line })),
    };
    const available = Math.max(0, 8_000 - progress.length - 3);
    const reply = `${available === 0 ? "" : answer.slice(-available)}▌`;
    return {
      rich: {
        blocks: reply === "▌" ? [quote] : [quote, { type: "paragraph", text: reply }],
        skip_entity_detection: true,
      },
      plain: `${progress}\n\n${reply}`,
    };
  }
}
