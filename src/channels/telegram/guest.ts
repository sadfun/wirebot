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
import { truncate } from "../../shared/text.js";
import { CompletionGuard } from "../completion-guard.js";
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

interface TelegramGuestMessage {
  readonly inlineMessageId: string;
  /** What it shows, which follow-up text is added to. */
  readonly text: string;
}

export class TelegramGuestResponder implements MessageResponder {
  #answer: TelegramGuestMessage | undefined;
  #answering: Promise<TelegramGuestMessage> | undefined;
  readonly #api: Api;
  readonly #guestQueryId: string;

  public constructor(api: Api, guestQueryId: string) {
    this.#api = api;
    this.#guestQueryId = guestQueryId;
  }

  public createStream(): OutboundStream {
    return new TelegramGuestReplyStream(this);
  }

  public async sendText(text: string): Promise<void> {
    const existing = this.#answering === undefined ? this.#answer : await this.#answering;
    if (existing === undefined) {
      await this.answer(guestMarkdown(text));
      return;
    }
    // Telegram accepts a single answer per guest query, so follow-up text
    // (for example a bridge error) is appended to the inline message.
    await this.edit(existing.inlineMessageId, guestMarkdown(`${existing.text}\n\n${text}`));
  }

  /** The guest's one message can take no answer. */
  public ask(): Promise<undefined> {
    return Promise.resolve(undefined);
  }

  public async answer(content: GuestContent): Promise<TelegramGuestMessage> {
    if (this.#answer !== undefined) return this.#answer;
    if (this.#answering !== undefined) return await this.#answering;
    this.#answering = this.sendAnswer(content).then((answer) => {
      this.#answer = answer;
      return answer;
    });
    try {
      return await this.#answering;
    } finally {
      this.#answering = undefined;
    }
  }

  public async edit(inlineMessageId: string, content: GuestContent): Promise<void> {
    try {
      await this.#api.editMessageTextInline(inlineMessageId, content.rich);
    } catch {
      await this.#api.editMessageTextInline(
        inlineMessageId,
        truncate(content.plain, plainTextLimit),
      );
    }
    this.#answer = { inlineMessageId, text: content.plain };
  }

  private async sendAnswer(content: GuestContent): Promise<TelegramGuestMessage> {
    const id = crypto.randomUUID().replaceAll("-", "").slice(0, 32);
    const answer = async (input: InputMessageContent): Promise<TelegramGuestMessage> => {
      const sent = await this.#api.answerGuestQuery(this.#guestQueryId, {
        type: "article",
        id,
        title: "Wirebot",
        input_message_content: input,
      });
      return { inlineMessageId: sent.inline_message_id, text: content.plain };
    };
    try {
      return await answer({ rich_message: content.rich });
    } catch {
      return await answer({ message_text: truncate(content.plain, plainTextLimit) });
    }
  }
}

class TelegramGuestReplyStream implements OutboundStream {
  #progress: ProgressSnapshot = { actions: [], plan: [] };
  #finalText = "";
  #inlineMessageId: string | undefined;
  #lastPublishedText = "";
  /** The query's one answer, a preview, on its way: the reply edits it. */
  #starting: Promise<void> | undefined;
  readonly #lifecycle = new CompletionGuard();
  readonly #responder: TelegramGuestResponder;
  readonly #throttle = new DraftThrottle(1_000, async () => await this.flushDraft());

  public constructor(responder: TelegramGuestResponder) {
    this.#responder = responder;
  }

  public async start(initialProgress?: ProgressSnapshot): Promise<void> {
    if (this.#lifecycle.closed || this.#inlineMessageId !== undefined) return;
    if (initialProgress !== undefined) this.#progress = initialProgress;
    this.#starting = this.publish(this.preview());
    await this.#starting;
    this.#throttle.touch();
    if (this.#throttle.dirty) this.scheduleDraft(true);
  }

  public setProgress(progress: ProgressSnapshot): void {
    if (this.#lifecycle.closed) return;
    this.#progress = progress;
    this.scheduleDraft();
  }

  public clearFinal(): void {
    this.#finalText = "";
  }

  public appendFinal(delta: string): void {
    if (this.#lifecycle.closed) return;
    this.#finalText += delta;
    this.scheduleDraft();
  }

  public async complete(
    text: string,
    attachments: readonly OutboundAttachment[] = [],
  ): Promise<readonly LostFile[]> {
    return await this.#lifecycle.run(async () => await this.finish(text, attachments));
  }

  public async fail(message: string): Promise<void> {
    await this.complete(message);
  }

  private async finish(
    text: string,
    attachments: readonly OutboundAttachment[],
  ): Promise<readonly LostFile[]> {
    this.#throttle.clear();
    await this.#throttle.settle();
    const attachmentNote =
      attachments.length === 0
        ? ""
        : `Generated files can only be attached in a direct chat with this bot: ${attachments
            .map((attachment) => safeFileName(attachment.filename, "attachment"))
            .join(", ")}${text.length === 0 ? "" : "\n\n"}`;
    const finalText = guestMarkdown(attachmentNote + text);
    await this.#starting?.catch(() => undefined);
    if (this.#inlineMessageId === undefined) await this.publish(finalText);
    else if (finalText.plain !== this.#lastPublishedText) {
      await this.edit(this.#inlineMessageId, finalText);
    }
    return attachments.map(({ filename }) => ({
      filename,
      reason: "files only go to a chat the bot is in",
    }));
  }

  /** Answer the query: it takes one answer, which later text edits. */
  private async publish(content: GuestContent): Promise<void> {
    const answer = await this.#responder.answer(content);
    this.#inlineMessageId = answer.inlineMessageId;
    this.#lastPublishedText = answer.text;
  }

  private async edit(inlineMessageId: string, content: GuestContent): Promise<void> {
    await this.#responder.edit(inlineMessageId, content);
    this.#lastPublishedText = content.plain;
  }

  private scheduleDraft(immediate = false): void {
    if (this.#lifecycle.closed) return;
    if (this.#inlineMessageId === undefined) {
      // No inline message yet; start() re-schedules once the query is answered.
      this.#throttle.markDirty();
      return;
    }
    this.#throttle.schedule(immediate);
  }

  private async flushDraft(): Promise<void> {
    const inlineMessageId = this.#inlineMessageId;
    if (this.#lifecycle.closed || inlineMessageId === undefined) return;
    const preview = this.preview();
    if (preview.plain === this.#lastPublishedText) return;
    await this.edit(inlineMessageId, preview);
  }

  /**
   * The work so far in a quote, a paragraph a line since Telegram's Markdown would join the
   * lines, then the reply as it comes. Neither is Markdown yet, and a command's file names are
   * no links.
   */
  private preview(): GuestContent {
    const progress = formatThinkingBlock(this.#progress, false);
    const quote = {
      type: "blockquote" as const,
      blocks: progress
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => ({ type: "paragraph" as const, text: line })),
    };
    const available = Math.max(0, 8_000 - progress.length - 3);
    const reply = `${available === 0 ? "" : this.#finalText.slice(-available)}▌`;
    return {
      rich: {
        blocks: reply === "▌" ? [quote] : [quote, { type: "paragraph", text: reply }],
        skip_entity_detection: true,
      },
      plain: `${progress}\n\n${reply}`,
    };
  }
}
