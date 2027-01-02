/**
 * The questions open in a messenger's chats: which prompt each is, whose
 * answer it takes, and what became of it. A question stays open until it is
 * answered, passed on or withdrawn: nothing here expires. The connector posts
 * the prompt with its own buttons (`post`) and takes them away again
 * (`close`); `context` is whatever it needs to find the prompt by then.
 */
import { type Question, WrittenAnswer } from "../core/channel.js";
import { withTimeout } from "../shared/async.js";
import { truncate } from "../shared/text.js";

export interface OpenQuestion<TContext> {
  /** Short enough for any messenger's button payload beside an option's index. */
  readonly token: string;
  /** Who may answer. */
  readonly userId: string;
  readonly question: Question;
  /** Of a question with several answers, the options picked so far. */
  readonly picked: ReadonlySet<string>;
  readonly context: TContext;
}

interface Pending<TContext> extends OpenQuestion<TContext> {
  readonly picked: Set<string>;
  readonly result: PromiseWithResolvers<readonly string[] | undefined>;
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

  /**
   * Whether one of the person's open questions may be answered in writing where
   * `here` says it stands: their next message there is to the bot, mention or not.
   */
  public takesWriting(userId: string, here: (context: TContext) => boolean): boolean {
    return [...this.#open.values()].some(
      (pending) =>
        pending.userId === userId &&
        pending.question.written !== undefined &&
        here(pending.context),
    );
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

  /** Pick an option of a question with several, or drop it again; the question as it then is. */
  public toggle(token: string, optionId: string): OpenQuestion<TContext> | undefined {
    const pending = this.#open.get(token);
    if (pending === undefined) return undefined;
    if (!pending.picked.delete(optionId)) pending.picked.add(optionId);
    return pending;
  }

  /** Answer with the options named, or with those picked so far. */
  public async answer(token: string, optionIds?: readonly string[]): Promise<void> {
    const pending = this.#open.get(token);
    if (pending === undefined) return;
    const { options } = pending.question;
    const wanted = new Set(optionIds ?? pending.picked);
    const chosen = options.filter((option) => wanted.has(option.id));
    await this.settle(
      token,
      chosen.map((option) => option.id),
      chosen.length === 0 ? "None of these." : answered(chosen.map((option) => option.label)),
    );
  }

  /** The person passed on it. */
  public async skip(token: string): Promise<void> {
    await this.settle(token, undefined, "Skipped.");
  }

  /** Close every question, as the connector stops: an answer still counts, as a message. */
  public async closeAll(): Promise<void> {
    const closing = [...this.#open.keys()].map(
      async (token) =>
        await this.settle(token, undefined, "Wirebot restarted. Send me your answer to go on."),
    );
    // One left with its buttons closes when it is pressed.
    await withTimeout(Promise.all(closing), closingTimeoutMs, "Too slow.").catch(() => undefined);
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

function answered(answers: readonly string[]): string {
  return `✅ ${truncate(answers.join(", "), longestOutcome)}`;
}
