/**
 * The agent's questions in Slack: posting one, taking its answer from the
 * buttons, and leaving it in the chat with what became of it.
 */
import type { Question } from "../../core/channel.js";
import { trimInsertionOrderedMap } from "../../shared/collections.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import {
  closedQuestionText,
  notYourQuestionText,
  type OpenQuestion,
  PendingQuestions,
} from "../questions.js";
import { isFormRefused, type SlackApi, type SlackBody, type SlackPlace } from "./api.js";
import type { SlackPress } from "./interaction.js";
import { isDirectChat } from "./message.js";
import { closedMessage, closedQuestion, openQuestion, parsePress } from "./question-blocks.js";

/** Where a question stands. */
interface PostedQuestion {
  readonly place: SlackPlace;
  readonly ts: string;
}

const rememberedOutcomes = 200;

export class SlackQuestions {
  readonly #api: SlackApi;
  readonly #logger: Logger;
  readonly #open = new PendingQuestions<PostedQuestion>(
    async (question, outcome) => await this.close(question, outcome),
  );
  /** How closed questions ended, for a second press that was on its way as the first one answered. */
  readonly #closed = new Map<string, SlackBody>();

  public constructor(api: SlackApi, logger: Logger) {
    this.#api = api;
    this.#logger = logger;
  }

  public async ask(
    place: SlackPlace,
    userId: string,
    question: Question,
    signal?: AbortSignal,
  ): Promise<readonly string[] | undefined> {
    return await this.#open.ask(userId, question, signal, async (token) => ({
      place,
      ts: await this.post(place, userId, question, token),
    }));
  }

  /** Whether the person's next message in this thread answers a question, mention or not. */
  public takesWriting(userId: string, { channel, threadTs }: SlackPlace): boolean {
    return this.#open.takesWriting(
      userId,
      ({ place }) => place.channel === channel && place.threadTs === threadTs,
    );
  }

  public async press({ userId, place, message, value, ticked }: SlackPress): Promise<void> {
    const pressed = parsePress(value);
    if (pressed === undefined) return;
    const { token, press } = pressed;
    const question = await this.#open.pressed(token);
    if (question === undefined) {
      const body = this.#closed.get(token) ?? closedMessage(message, closedQuestionText);
      await this.#api.updateMessage(place.channel, message.ts, body);
      return;
    }
    if (question.userId !== userId) {
      await this.#api.postEphemeral(place, userId, { text: notYourQuestionText });
      return;
    }
    if (press === "skip") return await this.#open.skip(token);
    const picked =
      press === "done"
        ? ticked.flatMap((option) => {
            const own = parsePress(option);
            return own?.token === token ? [own.press] : [];
          })
        : [press];
    const ids = question.question.options
      .filter((_option, index) => picked.includes(index))
      .map((option) => option.id);
    await this.#open.answer(token, ids);
  }

  public async closeAll(): Promise<void> {
    await this.#open.closeAll();
  }

  private async post(
    place: SlackPlace,
    userId: string,
    question: Question,
    token: string,
  ): Promise<string> {
    // In a direct chat there is nobody to hide the buttons from.
    const onlyFor = isDirectChat(place.channel) ? undefined : userId;
    try {
      return await this.#api.postMessage(place, openQuestion(question, token, onlyFor));
    } catch (error) {
      if (onlyFor === undefined || !isFormRefused(error)) throw error;
      this.#logger.info("Slack refused buttons for one person; everyone sees them", {
        error: errorMessage(error),
      });
      return await this.#api.postMessage(place, openQuestion(question, token, undefined));
    }
  }

  private async close(
    { token, question, context: { place, ts } }: OpenQuestion<PostedQuestion>,
    outcome: string,
  ): Promise<void> {
    const body = closedQuestion(question, outcome);
    this.#closed.set(token, body);
    trimInsertionOrderedMap(this.#closed, rememberedOutcomes);
    try {
      await this.#api.updateMessage(place.channel, ts, body);
    } catch (error) {
      this.#logger.warn("An answered question kept its buttons", { error: errorMessage(error) });
    }
  }
}
