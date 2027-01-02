/**
 * The questions agents have open in the chats. A person answers one with its
 * buttons, or by writing in the chat: their next message there is the answer.
 * Nothing here expires: a question stays until it is answered, passed on, or
 * withdrawn by whoever asked it.
 */
import {
  type MessageResponder,
  type ProviderReference,
  type Question,
  WrittenAnswer,
} from "./channel.js";

export type Answer =
  | { readonly picked: readonly string[] }
  /** The person's words. */
  | { readonly written: string };

/** A person an agent's work can ask. */
export interface Asking extends Pick<MessageResponder, "sendText"> {
  /** Undefined when they passed on the question, or `signal` withdrew it. */
  ask(question: Question, signal: AbortSignal): Promise<Answer | undefined>;
}

/** A question that takes a message for its answer. */
export interface OpenQuestion {
  /** Whose message it takes, by their id. */
  readonly personId: string;
  /** As `Question.written`. */
  readonly takes: "answer" | "instead";
  /**
   * Answer it with a message: it closes at once, showing the message's text.
   * `words` are what it says, once a voice message is turned into them. False
   * when it was answered or withdrawn meanwhile.
   */
  answer(message: { readonly text: string }, words?: () => Promise<string>): boolean;
}

export class Questions {
  /** By chat, in the order asked. */
  readonly #open = new Map<string, OpenQuestion[]>();

  /** The person a chat's agent asks. One the chat cannot tell from others, a guest, answers with buttons alone. */
  public asking(
    responder: MessageResponder,
    chat: string,
    person: ProviderReference | undefined,
  ): Asking {
    return {
      sendText: async (text, options) => await responder.sendText(text, options),
      ask: async (question, signal) => {
        if (question.written === undefined || person === undefined) {
          const { written: _written, ...withButtons } = question;
          const picked = await responder.ask(withButtons, signal);
          return picked === undefined ? undefined : { picked };
        }
        return await this.ask(responder, chat, person.id, question, question.written, signal);
      },
    };
  }

  /** The questions open in a chat now, the one asked last at the end. */
  public openIn(chat: string): readonly OpenQuestion[] {
    return this.#open.get(chat) ?? [];
  }

  private async ask(
    responder: MessageResponder,
    chat: string,
    personId: string,
    question: Question,
    takes: OpenQuestion["takes"],
    signal: AbortSignal,
  ): Promise<Answer | undefined> {
    const closing = new AbortController();
    let written: Promise<Answer> | undefined;
    const open: OpenQuestion = {
      personId,
      takes,
      answer: ({ text }, words = () => Promise.resolve(text)) => {
        if (!this.close(chat, open) || signal.aborted) return false;
        written = words().then((said) => ({ written: said }));
        written.catch(() => undefined);
        closing.abort(new WrittenAnswer(question.secret === true ? "(a secret)" : text));
        return true;
      },
    };
    const shown = (): void => {
      if (!signal.aborted) this.#open.set(chat, [...this.openIn(chat), open]);
    };
    try {
      const picked = await responder.ask(
        { ...question, shown },
        AbortSignal.any([signal, closing.signal]),
      );
      if (written !== undefined) return await written;
      return picked === undefined ? undefined : { picked };
    } finally {
      this.close(chat, open);
    }
  }

  /** Whether the question was still open. */
  private close(chat: string, question: OpenQuestion): boolean {
    const open = this.openIn(chat);
    const others = open.filter((other) => other !== question);
    if (others.length === 0) this.#open.delete(chat);
    else this.#open.set(chat, others);
    return others.length < open.length;
  }
}
