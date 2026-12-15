import { extname } from "node:path";
import { type Api, InputFile } from "grammy";
import type {
  Chat,
  InlineKeyboardMarkup,
  InputMessageContent,
  InputRichMessageWithoutUpload,
} from "grammy/types";
import type {
  ChoiceOption,
  MessageResponder,
  OutboundAttachment,
  OutboundMessage,
  OutboundStream,
  ProgressSnapshot,
  SendOptions,
} from "../../core/channel.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { truncate } from "../../shared/text.js";
import { encodeCommandAction } from "../command-actions.js";
import { CompletionGuard } from "../completion-guard.js";
import { DraftThrottle } from "../draft-throttle.js";
import { formatThinkingBlock, splitMessageText } from "../progress.js";
import { safeFileName } from "./message.js";
import type { TelegramReplyRoute } from "./route.js";

export type ChoiceRequester = (
  chat: Chat,
  route: TelegramReplyRoute,
  userId: number,
  prompt: string,
  options: readonly ChoiceOption[],
  signal?: AbortSignal,
) => Promise<string | undefined>;

interface TelegramSendParameters {
  readonly message_thread_id?: number;
  readonly direct_messages_topic_id?: number;
  readonly reply_parameters?: { readonly message_id: number };
}

export function telegramSendParameters(route: TelegramReplyRoute): TelegramSendParameters {
  const destination = route.destination;
  switch (destination.kind) {
    case "topic":
      return { message_thread_id: destination.messageThreadId };
    case "directMessagesTopic":
      return { direct_messages_topic_id: destination.directMessagesTopicId };
    case "genericThread":
      return { reply_parameters: { message_id: destination.replyToMessageId } };
    case "chat":
      return {};
  }
}

function activityParameters(route: TelegramReplyRoute): Readonly<{ message_thread_id?: number }> {
  switch (route.destination.kind) {
    case "topic":
      return { message_thread_id: route.destination.messageThreadId };
    case "genericThread":
      return { message_thread_id: route.destination.replyToMessageId };
    case "chat":
    case "directMessagesTopic":
      return {};
  }
}

function keyboard(options: SendOptions | undefined): InlineKeyboardMarkup | undefined {
  const button = options?.button;
  if (button === undefined) return undefined;
  return {
    inline_keyboard: [
      [
        button.kind === "webApp"
          ? { text: button.label, web_app: { url: button.url } }
          : { text: button.label, url: button.url },
      ],
    ],
  };
}

function commandKeyboard(
  message: OutboundMessage,
  logger: Logger,
): InlineKeyboardMarkup | undefined {
  const actions = message.actions;
  if (actions === undefined || actions.length === 0) return undefined;
  // The only producer is a scheduled run's message ("continue" plus a
  // UUID, ~48 bytes), comfortably inside Telegram's 64-byte callback-data cap.
  const rows = actions.flatMap((action) => {
    try {
      return [
        [
          {
            text: action.label.slice(0, 64),
            callback_data: encodeCommandAction(action.command.name, action.command.args),
          },
        ],
      ];
    } catch (error) {
      logger.warn("Dropped a Telegram command action", {
        command: action.command.name,
        error: errorMessage(error),
      });
      return [];
    }
  });
  if (rows.length === 0) return undefined;
  return { inline_keyboard: rows };
}

/**
 * Deliver a complete message: a rich-markdown attempt with a chunked
 * plain-text fallback, the optional action keyboard, then attachments.
 */
export async function publishTelegramMessage(
  api: Api,
  chatId: number,
  route: TelegramReplyRoute,
  message: OutboundMessage,
  logger: Logger,
): Promise<void> {
  if (message.text.length > 0) {
    await sendFinalText(api, chatId, route, message.text, commandKeyboard(message, logger), logger);
  }
  await sendTelegramAttachments(api, chatId, route, message.attachments ?? [], logger);
}

async function sendFinalText(
  api: Api,
  chatId: number,
  route: TelegramReplyRoute,
  text: string,
  replyMarkup: InlineKeyboardMarkup | undefined,
  logger: Logger,
): Promise<void> {
  const markup = replyMarkup === undefined ? {} : { reply_markup: replyMarkup };
  try {
    await api.sendRichMessage(
      chatId,
      { markdown: text },
      { ...telegramSendParameters(route), ...markup },
    );
    return;
  } catch (error) {
    logger.debug("Rich Telegram message failed; using plain chunks", {
      error: errorMessage(error),
    });
  }
  const chunks = splitTelegramText(text);
  for (const [index, chunk] of chunks.entries()) {
    await api.sendMessage(chatId, chunk, {
      ...telegramSendParameters(route),
      ...(index === chunks.length - 1 ? markup : {}),
    });
  }
}

export class TelegramResponder implements MessageResponder {
  readonly #api: Api;
  readonly #chat: Chat;
  readonly #route: TelegramReplyRoute;
  readonly #userId: number;
  readonly #requestChoice: ChoiceRequester;
  readonly #logger: Logger;

  public constructor(
    api: Api,
    chat: Chat,
    route: TelegramReplyRoute,
    userId: number,
    requestChoice: ChoiceRequester,
    logger: Logger,
  ) {
    this.#api = api;
    this.#chat = chat;
    this.#route = route;
    this.#userId = userId;
    this.#requestChoice = requestChoice;
    this.#logger = logger;
  }

  public createStream(): OutboundStream {
    return new TelegramReplyStream(this.#api, this.#chat, this.#route, this.#logger);
  }

  public async sendText(text: string, options?: SendOptions): Promise<void> {
    const replyMarkup = keyboard(options);
    if (replyMarkup !== undefined) {
      await this.#api.sendMessage(this.#chat.id, truncateTelegramText(text), {
        ...telegramSendParameters(this.#route),
        reply_markup: replyMarkup,
      });
      return;
    }
    for (const chunk of splitTelegramText(text)) {
      await this.#api.sendMessage(this.#chat.id, chunk, telegramSendParameters(this.#route));
    }
  }

  public async askChoice(
    prompt: string,
    options: readonly ChoiceOption[],
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    return await this.#requestChoice(
      this.#chat,
      this.#route,
      this.#userId,
      prompt,
      options,
      signal,
    );
  }
}

/** What a guest's inline message shows, and the plain text it shows where Telegram refuses that. */
interface GuestContent {
  readonly rich: InputRichMessageWithoutUpload;
  readonly plain: string;
}

/** Text as the agent wrote it: Markdown. */
function guestMarkdown(text: string): GuestContent {
  return { rich: { markdown: text.slice(0, 8_000) }, plain: text };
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

  public async askChoice(
    _prompt: string,
    _options: readonly ChoiceOption[],
  ): Promise<string | undefined> {
    return undefined;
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
      await this.#api.editMessageTextInline(inlineMessageId, truncateTelegramText(content.plain));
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
      return await answer({ message_text: truncateTelegramText(content.plain) });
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
  ): Promise<void> {
    await this.#lifecycle.run(async () => await this.finish(text, attachments));
  }

  public async fail(message: string): Promise<void> {
    await this.complete(message);
  }

  private async finish(text: string, attachments: readonly OutboundAttachment[]): Promise<void> {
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
    if (this.#inlineMessageId === undefined) {
      await this.publish(finalText);
      return;
    }
    if (finalText.plain === this.#lastPublishedText) return;
    await this.edit(this.#inlineMessageId, finalText);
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

class TelegramReplyStream implements OutboundStream {
  readonly #draftId = Math.floor(Math.random() * 2_000_000_000) + 1;
  #progress: ProgressSnapshot = { actions: [], plan: [] };
  #finalText = "";
  #draftMode: "rich" | "plain" | "none";
  #hasPublishedContent = false;
  #typingTimer: NodeJS.Timeout | undefined;
  readonly #lifecycle = new CompletionGuard();
  readonly #api: Api;
  readonly #chat: Chat;
  readonly #route: TelegramReplyRoute;
  readonly #logger: Logger;
  readonly #throttle = new DraftThrottle(250, async () => await this.flushDraft(), {
    onError: (error: unknown) => {
      this.#logger.debug("Telegram draft update failed", {
        error: errorMessage(error),
      });
    },
    immediateAfterFlush: (): boolean => !this.#hasPublishedContent,
  });

  public constructor(api: Api, chat: Chat, route: TelegramReplyRoute, logger: Logger) {
    this.#api = api;
    this.#chat = chat;
    this.#route = route;
    this.#logger = logger;
    this.#draftMode =
      chat.type === "private" && route.destination.kind !== "directMessagesTopic" ? "rich" : "none";
  }

  public async start(initialProgress?: ProgressSnapshot): Promise<void> {
    if (initialProgress !== undefined) this.#progress = initialProgress;
    if (this.#draftMode === "none") {
      this.startTyping();
      return;
    }
    this.#throttle.schedule(true);
    await this.#throttle.settle();
  }

  public setProgress(progress: ProgressSnapshot): void {
    this.#progress = progress;
    this.scheduleDraft(!this.#hasPublishedContent);
  }

  public clearFinal(): void {
    this.#finalText = "";
  }

  public appendFinal(delta: string): void {
    this.#finalText += delta;
    this.scheduleDraft(!this.#hasPublishedContent);
  }

  public async complete(
    text: string,
    attachments: readonly OutboundAttachment[] = [],
  ): Promise<void> {
    await this.#lifecycle.run(async () => {
      this.clearTimers();
      await this.#throttle.settle();
      if (text.length > 0) {
        try {
          await sendFinalText(this.#api, this.#chat.id, this.#route, text, undefined, this.#logger);
        } catch (error) {
          this.#logger.warn("Telegram final text delivery failed", {
            error: errorMessage(error),
          });
        }
      }
      await sendTelegramAttachments(
        this.#api,
        this.#chat.id,
        this.#route,
        attachments,
        this.#logger,
      );
    });
  }

  public async fail(message: string): Promise<void> {
    await this.complete(message);
  }

  private scheduleDraft(immediate = false): void {
    if (this.#lifecycle.closed || this.#draftMode === "none") return;
    this.#throttle.schedule(immediate);
  }

  private async flushDraft(): Promise<void> {
    if (this.#lifecycle.closed || this.#draftMode === "none") return;
    if (this.#draftMode === "rich") {
      const richMessage: InputRichMessageWithoutUpload = {
        blocks: [
          {
            type: "thinking",
            text: formatThinkingBlock(this.#progress),
          },
          ...(this.#finalText.length === 0
            ? []
            : [{ type: "paragraph" as const, text: this.#finalText.slice(-8_000) }]),
        ],
      };
      try {
        await this.#api.sendRichMessageDraft(this.#chat.id, this.#draftId, richMessage, {
          ...activityParameters(this.#route),
        });
        this.#hasPublishedContent ||= this.hasContent();
        return;
      } catch {
        this.#draftMode = "plain";
      }
    }

    try {
      const preview = (this.#finalText || formatThinkingBlock(this.#progress)).slice(-4_096);
      await this.#api.sendMessageDraft(this.#chat.id, this.#draftId, preview, {
        ...activityParameters(this.#route),
      });
      this.#hasPublishedContent ||= this.hasContent();
    } catch {
      this.#draftMode = "none";
      this.startTyping();
    }
  }

  private hasContent(): boolean {
    return (
      this.#finalText.length > 0 ||
      this.#progress.summary !== undefined ||
      this.#progress.message !== undefined ||
      this.#progress.actions.length > 0 ||
      this.#progress.plan.length > 0
    );
  }

  private startTyping(): void {
    // A draft that fails as the reply completes would otherwise type on after it.
    if (this.#lifecycle.closed || this.#route.destination.kind === "directMessagesTopic") return;
    const send = (): void => {
      void this.#api
        .sendChatAction(this.#chat.id, "typing", { ...activityParameters(this.#route) })
        .catch(() => undefined);
    };
    send();
    if (this.#typingTimer === undefined) {
      this.#typingTimer = setInterval(send, 4_000);
      this.#typingTimer.unref();
    }
  }

  private clearTimers(): void {
    this.#throttle.clear();
    if (this.#typingTimer !== undefined) clearInterval(this.#typingTimer);
    this.#typingTimer = undefined;
  }
}

async function sendTelegramAttachments(
  api: Api,
  chatId: number,
  route: TelegramReplyRoute,
  attachments: readonly OutboundAttachment[],
  logger: Logger,
): Promise<void> {
  const failed: string[] = [];
  for (const attachment of attachments) {
    const messageId = await sendTelegramAttachment(api, chatId, route, attachment, logger);
    if (messageId === undefined) failed.push(safeFileName(attachment.filename, "attachment"));
  }
  if (failed.length === 0) return;

  const message = `Could not send ${failed.join(", ")} as ${failed.length === 1 ? "an attachment" : "attachments"}.`;
  try {
    for (const chunk of splitTelegramText(message)) {
      await api.sendMessage(chatId, chunk, telegramSendParameters(route));
    }
  } catch (error) {
    logger.warn("Telegram attachment failure notice could not be sent", {
      error: errorMessage(error),
    });
  }
}

async function sendTelegramAttachment(
  api: Api,
  chatId: number,
  route: TelegramReplyRoute,
  attachment: OutboundAttachment,
  logger: Logger,
): Promise<number | undefined> {
  const filename = safeFileName(attachment.filename, "attachment");
  const input = (): InputFile => new InputFile(attachment.path, filename);
  const params = telegramSendParameters(route);
  const kind = telegramAttachmentKind(attachment.path);

  try {
    switch (kind) {
      case "photo":
        return (await api.sendPhoto(chatId, input(), params)).message_id;
      case "animation":
        return (await api.sendAnimation(chatId, input(), params)).message_id;
      case "video":
        return (await api.sendVideo(chatId, input(), params)).message_id;
      case "audio":
        return (await api.sendAudio(chatId, input(), params)).message_id;
      case "document":
        return (await api.sendDocument(chatId, input(), params)).message_id;
    }
  } catch (error) {
    let uploadError = error;
    if (kind !== "document") {
      logger.debug("Native Telegram attachment failed; using document", {
        filename,
        error: errorMessage(error),
      });
      try {
        return (await api.sendDocument(chatId, input(), params)).message_id;
      } catch (fallbackError) {
        uploadError = fallbackError;
      }
    }
    logger.warn("Telegram attachment upload failed", {
      filename,
      error: errorMessage(uploadError),
    });
  }
  return undefined;
}

type TelegramAttachmentKind = "photo" | "animation" | "video" | "audio" | "document";

function telegramAttachmentKind(path: string): TelegramAttachmentKind {
  switch (extname(path).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
    case ".png":
      return "photo";
    case ".gif":
      return "animation";
    case ".mp4":
      return "video";
    case ".mp3":
    case ".m4a":
      return "audio";
    default:
      return "document";
  }
}

export function splitTelegramText(text: string, limit = 4_096): readonly string[] {
  return splitMessageText(text, limit);
}

function truncateTelegramText(text: string, limit = 4_096): string {
  return truncate(text, limit);
}
