/**
 * The questions open in a messenger's chats: which prompt each is, whose
 * answer it takes, and what became of it. A question stays open until it is
 * answered, passed on or withdrawn: nothing here expires. The connector posts
 * the prompt with its own buttons (`post`) and takes them away again
 * (`close`); `context` is whatever it needs to find the prompt by then.
 */
import { type ChoiceOption, type Question, WrittenAnswer } from "../core/channel.js";
import { withTimeout } from "../shared/async.js";
import { truncate } from "../shared/text.js";

export interface OpenQuestion<TContext> {
  /** Short enough for any messenger's button payload beside an option's index. */
  readonly token: string;
  /** Who may answer. */
  readonly userId: string;
  readonly question: Question;
  /** Of a question with several answers, the indexes of the options picked so far. */
  readonly picked: Set<number>;
  readonly context: TContext;
}

interface Pending<TContext> extends OpenQuestion<TContext> {
  readonly result: PromiseWithResolvers<readonly string[] | undefined>;
}

/** What a press does: pick the option at an index, send those picked, or pass on the question. */
export type Press = number | "done" | "skip";

/** What a question's button carries: short enough for any messenger. */
export function pressValue(token: string, press: Press): string {
  return `${token}:${press}`;
}

export function readPressValue(
  value: string,
): Readonly<{ token: string; press: Press }> | undefined {
  const [, token, press] = /^([0-9a-f]{16}):(\d+|done|skip)$/u.exec(value) ?? [];
  if (token === undefined || press === undefined) return undefined;
  return { token, press: press === "done" || press === "skip" ? press : Number(press) };
}

/** Show under a prompt, now without its buttons, what became of the question. */
type CloseHandler<TContext> = (question: OpenQuestion<TContext>, outcome: string) => Promise<void>;

/** What a press on a question's button says once the question is not open: here, or since a restart. */
export const closedQuestionText = "This question is no longer open. Write to me instead.";
/** What a press by anyone else says. */
export const notYourQuestionText = "This question is for someone else.";
export const skipLabel = "Skip";
/** The button that sends the options picked, of a question with several. */
export const doneLabel = "Done";

const longestOutcome = 300;
/** A messenger that does not answer holds up no shutdown. */
const closingTimeoutMs = 5_000;

export class PendingQuestions<TContext> {
  readonly #open = new Map<string, Pending<TContext>>();
  /** Questions on their way to the messenger. */
  readonly #posting = new Map<string, Promise<void>>();
  readonly #close: CloseHandler<TContext>;

  public constructor(close: CloseHandler<TContext>) {
    this.#close = close;
  }

  /** Post a question and wait for its answer, as `MessageResponder.ask` promises it. */
  public async ask(
    userId: string,
    question: Question,
    signal: AbortSignal | undefined,
    post: (token: string) => Promise<TContext>,
  ): Promise<readonly string[] | undefined> {
    if (signal?.aborted === true) return undefined;
    const token = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    const result = Promise.withResolvers<readonly string[] | undefined>();
    const posting = Promise.withResolvers<void>();
    this.#posting.set(token, posting.promise);
    try {
      const context = await post(token);
      this.#open.set(token, { token, userId, question, picked: new Set(), context, result });
      question.shown?.();
    } finally {
      this.#posting.delete(token);
      posting.resolve();
    }
    const withdraw = (): void => {
      const reason: unknown = signal?.reason;
      void this.settle(
        token,
        undefined,
        reason instanceof WrittenAnswer ? writtenOutcome(question, reason) : "No longer needed.",
      );
    };
    signal?.addEventListener("abort", withdraw, { once: true });
    // It may have aborted while the prompt was posted.
    if (signal?.aborted) withdraw();
    try {
      return await result.promise;
    } finally {
      signal?.removeEventListener("abort", withdraw);
    }
  }

  /** The question a token names; undefined once it is not open. */
  public get(token: string): OpenQuestion<TContext> | undefined {
    return this.#open.get(token);
  }

  /** The question of a button that was pressed, which may be before the messenger has said that it is posted. */
  public async pressed(token: string): Promise<OpenQuestion<TContext> | undefined> {
    await this.#posting.get(token);
    return this.get(token);
  }

  /**
   * Do what was pressed. Of a question with several answers, a press on an
   * option picks it, or drops it again: true then, as its buttons have changed.
   */
  public async press(open: OpenQuestion<TContext>, press: Press): Promise<boolean> {
    const { token, question, picked } = open;
    if (press === "skip") {
      await this.settle(token, undefined, "Skipped.");
      return false;
    }
    if (press === "done") {
      await this.answer(
        token,
        question.options.filter((_option, index) => picked.has(index)),
      );
      return false;
    }
    const option = question.options[press];
    if (option === undefined) return false;
    if (question.multiple === true) {
      if (!picked.delete(press)) picked.add(press);
      return true;
    }
    await this.answer(token, [option]);
    return false;
  }

  /** Close every question, as the connector stops. */
  public async closeAll(): Promise<void> {
    const closing = [...this.#open].map(
      async ([token, { question }]) =>
        await this.settle(token, undefined, `Wirebot restarted.${wayOn(question)}`),
    );
    // One left with its buttons closes when it is pressed.
    await withTimeout(Promise.all(closing), closingTimeoutMs, "Too slow.").catch(() => undefined);
  }

  private async answer(token: string, chosen: readonly ChoiceOption[]): Promise<void> {
    await this.settle(
      token,
      chosen.map(({ id }) => id),
      chosen.length === 0 ? "None of these." : answered(chosen.map(({ label }) => label)),
    );
  }

  private async settle(
    token: string,
    answer: readonly string[] | undefined,
    outcome: string,
  ): Promise<void> {
    const pending = this.#open.get(token);
    if (pending === undefined) return;
    this.#open.delete(token);
    pending.result.resolve(answer);
    // The answer counts whether or not the prompt can be changed.
    await this.#close(pending, outcome).catch(() => undefined);
  }
}

/**
 * The line under a prompt that may be answered in writing; none under one that
 * may not. `how` is how a message gets to the bot in that chat, where writing
 * alone does not do: "reply to this message".
 */
export function writtenHint(question: Question, how = "write"): string | undefined {
  if (question.written === undefined) return undefined;
  const what = question.written === "answer" ? "your answer" : "what to do instead";
  const line = how === "write" ? `write ${what}` : `${how} with ${what}`;
  return question.options.length === 0
    ? `${line.slice(0, 1).toUpperCase()}${line.slice(1)}.`
    : `Or ${line}.`;
}

/** What is written instead of picking refuses what was asked. */
function writtenOutcome(question: Question, { text }: WrittenAnswer): string {
  return question.written === "instead"
    ? `Declined: ${truncate(text, longestOutcome)}`
    : answered([text]);
}

/** How a person goes on from a question a restart closed: to one that takes writing, an answer still counts. */
function wayOn({ written, command }: Question): string {
  if (written !== undefined) return " Send me your answer to go on.";
  // Of any other, whoever asked says more: an agent that goes on asks anew.
  return command === undefined ? "" : ` Send ${command} to try again.`;
}

function answered(answers: readonly string[]): string {
  return `✅ ${truncate(answers.join(", "), longestOutcome)}`;
}
