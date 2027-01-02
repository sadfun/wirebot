/**
 * Posting a reply, its text and its files as one message. Where Telegram
 * refuses that, everything it does take goes, and the chat is told what could
 * not: one bad file loses neither the text nor the other files.
 */
import { type Api, GrammyError, HttpError } from "grammy";
import type { InlineKeyboardMarkup } from "grammy/types";
import type { LostFile, OutboundAttachment } from "../../core/channel.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { truncate } from "../../shared/text.js";
import { closeCode, splitMarkdown } from "../markdown.js";
import { neverLeft, Patience } from "../patience.js";
import { lossNotice } from "../post-reply.js";
import { type Album, albumsOf, ClassicMessages, captionLimit, plainTextLimit } from "./classic.js";
import {
  asDocument,
  composeReply,
  filesOf,
  type RichPart,
  richMessage,
  textOf,
  withDocuments,
} from "./composition.js";
import { escapeMarkdown } from "./markdown.js";
import { judgeFiles, type OutboundFile } from "./outbound-files.js";
import { replyingTo, type TelegramPlace, telegramSendParameters } from "./place.js";

export interface Reply {
  /** Markdown. */
  readonly text: string;
  readonly attachments: readonly OutboundAttachment[];
  readonly markup?: InlineKeyboardMarkup | undefined;
}

/** What stands in the chat in the reply's place until it comes. */
interface Placeholder {
  readonly isStanding: boolean;
  becomePlain(text: string): Promise<void>;
}

const noPlaceholder: Placeholder = { isStanding: false, becomePlain: () => Promise.resolve() };

export class TelegramPoster {
  readonly #api: Api;
  readonly #uploadLimitMegabytes: number;
  readonly #logger: Logger;

  public constructor(api: Api, uploadLimitMegabytes: number, logger: Logger) {
    this.#api = api;
    this.#uploadLimitMegabytes = uploadLimitMegabytes;
    this.#logger = logger;
  }

  /**
   * Post a reply; it rejects when nothing at all was posted, and resolves with
   * the files that did not go. An empty one posts nothing.
   */
  public async post(
    place: TelegramPlace,
    reply: Reply,
    placeholder: Placeholder = noPlaceholder,
  ): Promise<readonly LostFile[]> {
    const { files, refused } = await judgeFiles(reply.attachments, this.#uploadLimitMegabytes);
    const text = [closeCode(reply.text), ...lossNotice(0, refused).map(escapeMarkdown)]
      .filter((paragraph) => paragraph.length > 0)
      .join("\n\n");
    if (text.length === 0 && files.length === 0) return [];
    const delivery = new Delivery(this.#api, place, placeholder, this.#logger);
    return [...refused, ...(await delivery.run(composeReply(text, files), reply.markup))];
  }
}

const brokeOff = "the connection broke while it was sent, so it may have arrived or not";

/** One reply on its way: what of it was posted, and what was lost. */
class Delivery {
  readonly #api: Api;
  readonly #place: TelegramPlace;
  readonly #placeholder: Placeholder;
  readonly #logger: Logger;
  readonly #classic: ClassicMessages;
  /** The first message posted: files that come after it answer it. */
  #first: number | undefined;
  #lostTexts = 0;
  /** What went wrong last. */
  #failure: unknown;
  readonly #patience = new Patience();
  readonly #lostFiles: LostFile[] = [];

  public constructor(api: Api, place: TelegramPlace, placeholder: Placeholder, logger: Logger) {
    this.#api = api;
    this.#place = place;
    this.#placeholder = placeholder;
    this.#logger = logger;
    this.#classic = new ClassicMessages(api, place);
  }

  /** Send it all; resolves with the files that did not go. */
  public async run(
    parts: readonly RichPart[],
    markup: InlineKeyboardMarkup | undefined,
  ): Promise<readonly LostFile[]> {
    const last = parts.findLast((part) => part.body.length > 0) ?? parts[0];
    for (const part of parts) {
      const buttons = part === last ? markup : undefined;
      if (part.body.length === 0) await this.sendFiles(part, buttons);
      else await this.sendPart(part, buttons);
    }
    await this.sayWhatWasLost();
    return this.#lostFiles;
  }

  /** Text with its files, by the first way of these Telegram takes. */
  private async sendPart(part: RichPart, markup?: InlineKeyboardMarkup): Promise<void> {
    const files = filesOf(part);
    let failure = await this.sendRich(part, markup);
    if (failure === undefined) return;
    if (files.some((file) => file.kind !== "document") && isAboutFile(failure)) {
      failure = await this.sendRich(withDocuments(part), markup);
      if (failure === undefined) return;
    }

    // It may have arrived after all: the text is worth saying twice, and no more; the files are not.
    const isUnsure = failure instanceof HttpError;
    if (isUnsure) this.lose(files, brokeOff);
    const remaining = isUnsure ? [] : files;
    const text = textOf(part);
    if ((files.length > 0 || isUnsure) && text.length > 0 && !isAboutText(failure)) {
      failure = await this.sendRich({ body: text, placed: [], beside: [] }, markup);
      const isLost = failure instanceof HttpError;
      if (isLost) this.#lostTexts += 1;
      if (isLost || failure === undefined) {
        for (const file of remaining) await this.sendAlbum([file]);
        return;
      }
    }
    await this.sendPlain(text, remaining, markup);
  }

  /** Files without a text: as Telegram's own albums, or together in a rich message. */
  private async sendFiles(part: RichPart, markup?: InlineKeyboardMarkup): Promise<void> {
    const files = filesOf(part);
    const [album, ...others] = albumsOf(files);
    if (album === undefined) return;
    const isNative =
      others.length === 0 &&
      !this.#placeholder.isStanding &&
      (markup === undefined || album.length === 1);
    if (!isNative) {
      const failure = await this.sendRich(part, markup);
      if (failure === undefined) return;
      if (failure instanceof HttpError) {
        this.lose(files, brokeOff);
        return;
      }
    }
    await this.sendAlbum(album, markup);
    for (const other of others) await this.sendAlbum(other);
  }

  /** What Telegram takes in no rich message: the text as it is written, then the files. */
  private async sendPlain(
    text: string,
    files: readonly OutboundFile[],
    markup?: InlineKeyboardMarkup,
  ): Promise<void> {
    const [album, ...others] = albumsOf(files);
    if (album === undefined || text.length === 0 || !isCaption(text, album, markup)) {
      await this.sendChunks(text, markup);
      for (const each of albumsOf(files)) await this.sendAlbum(each);
      return;
    }
    await this.#placeholder.becomePlain(text);
    const failure = await this.tryAlbum(album, { caption: text, markup });
    if (failure !== undefined) {
      await this.sendChunks(text, markup);
      await this.recover(album, failure);
    }
    for (const other of others) await this.sendAlbum(other);
  }

  private async sendChunks(text: string, markup?: InlineKeyboardMarkup): Promise<void> {
    if (text.length === 0) return;
    const chunks = splitMarkdown(text, plainTextLimit);
    await this.#placeholder.becomePlain(chunks[0] ?? "");
    for (const [index, chunk] of chunks.entries()) {
      const buttons = index === chunks.length - 1 ? markup : undefined;
      const failure = await this.attempt(async () => await this.#classic.text(chunk, buttons));
      if (failure !== undefined) this.#lostTexts += 1;
    }
    // A chat that takes no plain text takes no files either.
    if (this.#first === undefined) throw this.#failure;
  }

  private async sendAlbum(album: Album, markup?: InlineKeyboardMarkup): Promise<void> {
    const failure = await this.tryAlbum(album, { markup });
    if (failure !== undefined) await this.recover(album, failure);
  }

  /** An album that did not go: its files go one by one, each as what it is, or else as a document. */
  private async recover(album: Album, failure: unknown): Promise<void> {
    const [file, ...others] = album;
    if (failure instanceof HttpError) this.lose(album, brokeOff);
    else if (others.length > 0) for (const each of album) await this.sendAlbum([each]);
    else if (file.kind !== "document") await this.sendAlbum([asDocument(file)]);
    else this.lose(album);
  }

  private lose(files: readonly OutboundFile[], reason?: string): void {
    for (const { linkedAs: filename } of files) {
      this.#lostFiles.push(reason === undefined ? { filename } : { filename, reason });
    }
  }

  private async sayWhatWasLost(): Promise<void> {
    // A reply that was lost whole is for whoever gave it to tell of.
    if (this.#first === undefined && this.#lostTexts > 0) throw this.#failure;
    const lines = lossNotice(this.#lostTexts, this.#lostFiles);
    if (lines.length === 0) return;
    const notice = truncate(lines.join("\n"), plainTextLimit);
    await this.attempt(async () => await this.#classic.text(notice));
    if (this.#first === undefined) throw this.#failure;
  }

  private async sendRich(part: RichPart, markup?: InlineKeyboardMarkup): Promise<unknown> {
    // What is only files belongs to the message with the text.
    const answered = part.body.length === 0 ? this.#first : undefined;
    return await this.attempt(async () => {
      const sent = await this.#api.sendRichMessage(this.#place.chatId, richMessage(part), {
        ...telegramSendParameters(this.#place),
        ...(answered === undefined ? {} : replyingTo(answered)),
        ...(markup === undefined ? {} : { reply_markup: markup }),
      });
      return sent.message_id;
    });
  }

  private async tryAlbum(
    album: Album,
    options?: Parameters<ClassicMessages["album"]>[1],
  ): Promise<unknown> {
    return await this.attempt(async () => await this.#classic.album(album, options, this.#first));
  }

  /** Make one message; what went wrong, or undefined once it is posted. */
  private async attempt(send: () => Promise<number>): Promise<unknown> {
    try {
      const isThere = async (): Promise<unknown> => await this.#api.getMe();
      const messageId = await this.#patience.post(send, isAway, isThere);
      this.#first ??= messageId;
      return undefined;
    } catch (error) {
      // The person blocked the bot, or the group put it out: nothing else will pass.
      if (error instanceof GrammyError && [401, 403].includes(error.error_code)) throw error;
      this.#logger.warn("Telegram did not take a message of a reply", {
        error: errorMessage(error),
      });
      this.#failure = error;
      return error;
    }
  }
}

/** Whether Telegram surely did not take a message, and may later. */
function isAway(error: unknown): boolean {
  if (error instanceof GrammyError) return error.error_code >= 500;
  // A server in front of it answers with a page, which is no JSON.
  return (
    error instanceof HttpError && (error.error instanceof SyntaxError || neverLeft(error.error))
  );
}

/** Whether a text may stand under an album, which takes no buttons. */
function isCaption(text: string, album: Album, markup: InlineKeyboardMarkup | undefined): boolean {
  return text.length <= captionLimit && (markup === undefined || album.length === 1);
}

/** The structure of the text itself: too long, too deep, too many blocks. */
function isAboutText(failure: unknown): boolean {
  return (
    failure instanceof GrammyError &&
    /RICH_MESSAGE_(?:TEXT|BLOCKS|DEPTH|TABLE|TOO)/iu.test(failure.description)
  );
}

function isAboutRights(failure: unknown): boolean {
  return failure instanceof GrammyError && /not enough rights/iu.test(failure.description);
}

/**
 * Whether a file may be to blame. Telegram does not say which, and takes any
 * as a document; one it may not send, or not at that size, it takes no better so.
 */
function isAboutFile(failure: unknown): boolean {
  return (
    failure instanceof GrammyError &&
    failure.error_code === 400 &&
    !isAboutText(failure) &&
    !isAboutRights(failure)
  );
}
