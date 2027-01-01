/** Answering a person in a Telegram chat: streamed replies, short texts and questions. */
import type { Api } from "grammy";
import type {
  MessageResponder,
  OutboundStream,
  Question,
  SendOptions,
} from "../../core/channel.js";
import type { Logger } from "../../shared/logger.js";
import { truncate } from "../../shared/text.js";
import { splitMessageText } from "../progress.js";
import { plainTextLimit } from "./classic.js";
import type { DraftTraffic } from "./draft-traffic.js";
import { telegramSendParameters } from "./place.js";
import type { TelegramPoster } from "./poster.js";
import { ReplyPreview } from "./preview.js";
import type { AskedPerson, TelegramQuestions } from "./questions.js";
import { TelegramReplyStream } from "./stream.js";

/** What answering takes, the same for every chat. */
export interface TelegramAnswering {
  readonly api: Api;
  readonly poster: TelegramPoster;
  readonly traffic: DraftTraffic;
  readonly questions: TelegramQuestions;
  readonly logger: Logger;
}

/** It has no `tellAlone`: the agents act as the bot, and can read whatever it sends to a chat. */
export class TelegramResponder implements MessageResponder {
  readonly #answering: TelegramAnswering;
  readonly #person: AskedPerson;

  public constructor(answering: TelegramAnswering, person: AskedPerson) {
    this.#answering = answering;
    this.#person = person;
  }

  public createStream(): OutboundStream {
    const { api, poster, traffic, logger } = this.#answering;
    const { place } = this.#person;
    const preview = new ReplyPreview(api, place, traffic, logger);
    return new TelegramReplyStream(place, preview, poster, logger);
  }

  public async sendText(text: string, options?: SendOptions): Promise<void> {
    const { api } = this.#answering;
    const { place } = this.#person;
    const parameters = telegramSendParameters(place);
    if (options?.button !== undefined) {
      const { label, url } = options.button;
      await api.sendMessage(place.chatId, truncate(text, plainTextLimit), {
        ...parameters,
        reply_markup: { inline_keyboard: [[{ text: label, url }]] },
      });
      return;
    }
    for (const chunk of splitMessageText(text, plainTextLimit)) {
      await api.sendMessage(place.chatId, chunk, parameters);
    }
  }

  public async ask(
    question: Question,
    signal?: AbortSignal,
  ): Promise<readonly string[] | undefined> {
    return await this.#answering.questions.ask(this.#person, question, signal);
  }
}
