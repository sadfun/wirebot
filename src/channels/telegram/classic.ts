/**
 * Telegram's messages of before the rich ones: a plain text, a single file, an
 * album of files of one kind. Files without a text go this way, and so does a
 * reply Telegram takes in no rich message.
 */
import type { Api } from "grammy";
import type { InlineKeyboardMarkup, Message } from "grammy/types";
import { inputFile, inputMedia } from "./composition.js";
import type { OutboundFile, OutboundFileKind } from "./outbound-files.js";
import { replyingTo, type TelegramPlace, telegramSendParameters } from "./place.js";

export const plainTextLimit = 4_096;
export const captionLimit = 1_024;
const filesPerAlbum = 10;

/** Files that go in one message, or in an album: Telegram mixes photos with videos alone. */
export type Album = readonly [OutboundFile, ...OutboundFile[]];

const albumKinds: readonly (readonly OutboundFileKind[])[] = [
  ["photo", "video"],
  ["audio"],
  ["document"],
];
const soleKinds: readonly OutboundFileKind[] = ["animation", "voice"];

/** The files in as few albums as they fit in, an album of one being a single file. */
export function albumsOf(files: readonly OutboundFile[]): readonly Album[] {
  return [
    ...albumKinds.flatMap((kinds) => inTens(files.filter((file) => kinds.includes(file.kind)))),
    ...files.filter((file) => soleKinds.includes(file.kind)).map((file): Album => [file]),
  ];
}

function inTens(files: readonly OutboundFile[]): readonly Album[] {
  const [first, ...others] = files.slice(0, filesPerAlbum);
  return first === undefined ? [] : [[first, ...others], ...inTens(files.slice(filesPerAlbum))];
}

interface ClassicOptions {
  readonly caption?: string;
  /** An album takes none. */
  readonly markup?: InlineKeyboardMarkup | undefined;
}

export class ClassicMessages {
  readonly #api: Api;
  readonly #place: TelegramPlace;

  public constructor(api: Api, place: TelegramPlace) {
    this.#api = api;
    this.#place = place;
  }

  /** Post a text no longer than `plainTextLimit`, as it is. */
  public async text(text: string, markup?: InlineKeyboardMarkup): Promise<number> {
    const sent = await this.#api.sendMessage(this.#place.chatId, text, {
      ...telegramSendParameters(this.#place),
      ...(markup === undefined ? {} : { reply_markup: markup }),
    });
    return sent.message_id;
  }

  /** Post an album or a single file, in answer to a message where one is given; its first id. */
  public async album(
    album: Album,
    { caption, markup }: ClassicOptions = {},
    answered?: number,
  ): Promise<number> {
    const parameters = {
      ...telegramSendParameters(this.#place),
      ...(answered === undefined ? {} : replyingTo(answered)),
    };
    const [file, ...others] = album;
    if (others.length === 0) {
      const sent = await this.file(file, {
        ...parameters,
        ...(caption === undefined ? {} : { caption }),
        ...(markup === undefined ? {} : { reply_markup: markup }),
      });
      return sent.message_id;
    }
    // Photos show a caption under them all if one alone has it, documents each its own.
    const captioned = file.kind === "photo" || file.kind === "video" ? file : album.at(-1);
    const media = album.map((item) => ({
      ...inputMedia(item),
      ...(caption !== undefined && item === captioned ? { caption } : {}),
    }));
    const sent = await this.#api.sendMediaGroup(
      this.#place.chatId,
      media as Parameters<Api["sendMediaGroup"]>[1],
      parameters,
    );
    return sent[0]?.message_id ?? 0;
  }

  private async file(
    file: OutboundFile,
    parameters: ReturnType<typeof telegramSendParameters> & {
      readonly caption?: string;
      readonly reply_markup?: InlineKeyboardMarkup;
    },
  ): Promise<Message> {
    const { chatId } = this.#place;
    const input = inputFile(file);
    switch (file.kind) {
      case "photo":
        return await this.#api.sendPhoto(chatId, input, parameters);
      case "video":
        return await this.#api.sendVideo(chatId, input, parameters);
      case "animation":
        return await this.#api.sendAnimation(chatId, input, parameters);
      case "audio":
        return await this.#api.sendAudio(chatId, input, parameters);
      case "voice":
        return await this.#api.sendVoice(chatId, input, parameters);
      case "document":
        return await this.#api.sendDocument(chatId, input, {
          ...parameters,
          disable_content_type_detection: true,
        });
    }
  }
}
