/**
 * Asking a person in a Telegram chat, with buttons or for words, and showing
 * under the question what became of it.
 */
import type { Api } from "grammy";
import type { CallbackQuery, InlineKeyboardMarkup } from "grammy/types";
import type { Question } from "../../core/channel.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { truncate } from "../../shared/text.js";
import { DraftThrottle } from "../draft-throttle.js";
import {
  closedQuestionText,
  notYourQuestionText,
  type OpenQuestion,
  PendingQuestions,
} from "../questions.js";
import { plainTextLimit } from "./classic.js";
import type { DraftTraffic } from "./draft-traffic.js";
import { escapeMarkdown } from "./markdown.js";
import { isPersonalChat, replyingTo, type TelegramPlace, telegramSendParameters } from "./place.js";
import { answerHint, questionButtons, questionText, readPress } from "./question-text.js";
import { telegramConversationKey } from "./references.js";

/** Whom to ask, and where. */
export interface AskedPerson {
  readonly place: TelegramPlace;
  readonly userId: number;
  /** The message of theirs that led to the question. */
  readonly messageId?: number | undefined;
}

/** A question as it stands in the chat. */
interface PostedQuestion {
  readonly place: TelegramPlace;
  readonly messageId: number;
  /** What it says, without the hint that it may be answered in writing. */
  readonly text: string;
  readonly isRich: boolean;
  /** One change of the buttons at a time, always to how they are by then. */
  readonly buttons: DraftThrottle;
}

export class TelegramQuestions {
  readonly #api: Api;
  readonly #traffic: DraftTraffic;
  readonly #logger: Logger;
  readonly #pending = new PendingQuestions<PostedQuestion>(
    async ({ context }, outcome) => await this.close(context, outcome),
  );

  public constructor(api: Api, traffic: DraftTraffic, logger: Logger) {
    this.#api = api;
    this.#traffic = traffic;
    this.#logger = logger;
  }

  /** Ask, with no draft in that place until the question is closed. */
  public async ask(
    asked: AskedPerson,
    question: Question,
    signal: AbortSignal | undefined,
  ): Promise<readonly string[] | undefined> {
    const release = await this.#traffic.hold(asked.place);
    try {
      return await this.#pending.ask(
        String(asked.userId),
        question,
        signal,
        async (token) => await this.post(asked, question, token),
      );
    } finally {
      release();
    }
  }

  /** Whether a person's next message in a place is the answer to a question. */
  public expects(userId: number, place: TelegramPlace): boolean {
    const key = telegramConversationKey(place);
    return this.#pending.takesWriting(
      String(userId),
      (posted) => telegramConversationKey(posted.place) === key,
    );
  }

  /** A press on a button that is no command: on a question's, open or not any more. */
  public async press(query: CallbackQuery): Promise<void> {
    const press = readPress(query.data ?? "");
    const open = press === undefined ? undefined : await this.#pending.pressed(press.token);
    if (press === undefined || open === undefined) {
      await this.tell(query, closedQuestionText);
      await this.removeButtons(query.message?.chat.id, query.message?.message_id);
      return;
    }
    if (open.userId !== String(query.from.id)) {
      await this.tell(query, notYourQuestionText);
      return;
    }
    // Telegram's app turns the button's wheel until the press is acknowledged.
    void this.tell(query);
    if (press.press === "skip") await this.#pending.skip(press.token);
    else if (press.press === "done") await this.#pending.answer(press.token);
    else await this.pick(open, press.press);
  }

  /** Close every question, as the connector stops. */
  public async closeAll(): Promise<void> {
    await this.#pending.closeAll();
  }

  private async pick(open: OpenQuestion<PostedQuestion>, index: number): Promise<void> {
    const option = open.question.options[index];
    if (option === undefined) return;
    if (open.question.multiple !== true) {
      await this.#pending.answer(open.token, [option.id]);
      return;
    }
    this.#pending.toggle(open.token, option.id);
    open.context.buttons.schedule();
  }

  private async post(
    { place, userId, messageId: askedMessage }: AskedPerson,
    question: Question,
    token: string,
  ): Promise<PostedQuestion> {
    const isGroup = !isPersonalChat(place);
    const text = questionText(question);
    const hint = answerHint(question, isGroup);
    const sent = await this.send(
      place,
      hint === undefined ? text : `${text}\n\n${hint}`,
      isGroup ? askedMessage : undefined,
      questionButtons({ question, picked: new Set() }, token),
    );
    this.#logger.debug("Asked a question in Telegram", { userId, messageId: sent.messageId });
    return {
      ...sent,
      place,
      text,
      buttons: this.buttonUpdates(place.chatId, sent.messageId, token),
    };
  }

  private async send(
    place: TelegramPlace,
    text: string,
    answered: number | undefined,
    markup: InlineKeyboardMarkup,
  ): Promise<{ readonly messageId: number; readonly isRich: boolean }> {
    const parameters = {
      ...telegramSendParameters(place),
      ...(answered === undefined ? {} : replyingTo(answered)),
      reply_markup: markup,
    };
    try {
      const sent = await this.#api.sendRichMessage(place.chatId, { markdown: text }, parameters);
      return { messageId: sent.message_id, isRich: true };
    } catch (error) {
      this.#logger.debug("Telegram did not take a rich question; asking in plain text", {
        error: errorMessage(error),
      });
      const plain = truncate(text, plainTextLimit);
      const sent = await this.#api.sendMessage(place.chatId, plain, parameters);
      return { messageId: sent.message_id, isRich: false };
    }
  }

  private buttonUpdates(chatId: number, messageId: number, token: string): DraftThrottle {
    const update = async (): Promise<void> => {
      const open = this.#pending.get(token);
      if (open === undefined) return;
      const markup = questionButtons(open, token);
      await this.#api.editMessageReplyMarkup(chatId, messageId, { reply_markup: markup });
    };
    return new DraftThrottle(0, update, {
      // Two presses that undo each other change nothing, which Telegram calls an error.
      onError: (error) =>
        this.#logger.debug("Could not update a question's buttons", {
          error: errorMessage(error),
        }),
    });
  }

  /** Take the buttons away, and say under the question what became of it. */
  private async close(posted: PostedQuestion, outcome: string): Promise<void> {
    const { chatId } = posted.place;
    posted.buttons.clear();
    await posted.buttons.settle();
    const separator = "\n\n";
    const { isRich, text } = posted;
    const closed = isRich
      ? { markdown: `${text}${separator}${escapeMarkdown(outcome)}` }
      : `${truncate(text, plainTextLimit - outcome.length - separator.length)}${separator}${outcome}`;
    try {
      await this.#api.editMessageText(chatId, posted.messageId, closed);
    } catch (error) {
      this.#logger.debug("Could not show a question's outcome", { error: errorMessage(error) });
      await this.removeButtons(chatId, posted.messageId);
    }
  }

  private async removeButtons(chatId?: number, messageId?: number): Promise<void> {
    if (chatId === undefined || messageId === undefined) return;
    // They may be gone already.
    await this.#api.editMessageReplyMarkup(chatId, messageId).catch(() => undefined);
  }

  /** Acknowledge a press, with words where it did nothing; Telegram takes none for an old one. */
  private async tell(query: CallbackQuery, text?: string): Promise<void> {
    await this.#api
      .answerCallbackQuery(query.id, text === undefined ? {} : { text })
      .catch(() => undefined);
  }
}
