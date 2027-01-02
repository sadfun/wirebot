/** Answering a person in a Telegram chat: streamed replies, short texts and questions. */
import type { Api } from "grammy";
import type { InlineKeyboardMarkup } from "grammy/types";
import type {
  ActionButton,
  MessageResponder,
  OutboundStream,
  Question,
  SendOptions,
} from "../../core/channel.js";
import type { Logger } from "../../shared/logger.js";
import { truncate } from "../../shared/text.js";
import { splitMarkdown } from "../markdown.js";
import { plainTextLimit } from "./classic.js";
import type { DraftTraffic } from "./draft-traffic.js";
import { telegramSendParameters } from "./place.js";
import type { TelegramPoster } from "./poster.js";
import { TelegramReplyStream } from "./preview.js";
import type { AskedPerson, TelegramQuestions } from "./questions.js";

/** What answering takes, the same for every chat. */
export interface TelegramAnswering {
  readonly api: Api;
  readonly poster: TelegramPoster;
  readonly traffic: DraftTraffic;
  readonly questions: TelegramQuestions;
  readonly logger: Logger;
}

export class TelegramResponder implements MessageResponder {
  readonly #answering: TelegramAnswering;
  readonly #person: AskedPerson;

  public constructor(answering: TelegramAnswering, person: AskedPerson) {
    this.#answering = answering;
    this.#person = person;
  }

  public createStream(): OutboundStream {
    return new TelegramReplyStream(this.#answering, this.#person.place);
  }

  public async sendText(text: string, options?: SendOptions): Promise<void> {
    const { api } = this.#answering;
    const { place } = this.#person;
    const parameters = telegramSendParameters(place);
    if (options?.button !== undefined) {
      await api.sendMessage(place.chatId, truncate(text, plainTextLimit), {
        ...parameters,
        reply_markup: keyboard(options.button),
        // A sign-in link is for who asked for it: an agent, which has the bot's API, cannot copy it elsewhere.
        protect_content: true,
      });
      return;
    }
    for (const chunk of splitMarkdown(text, plainTextLimit)) {
      await api.sendMessage(place.chatId, chunk, parameters);
    }
  }

  public async ask(
    question: Question,
    signal?: AbortSignal,
  ): Promise<readonly string[] | undefined> {
    return await this.#answering.questions.ask(this.#person, question, signal);
  }

  public async showTyping(): Promise<void> {
    const { place } = this.#person;
    // Telegram takes no actions in a channel's direct messages.
    if (place.destination.kind === "directMessagesTopic") return;
    await this.#answering.api.sendChatAction(place.chatId, "typing", telegramSendParameters(place));
  }
}

function keyboard(button: ActionButton): InlineKeyboardMarkup {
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
