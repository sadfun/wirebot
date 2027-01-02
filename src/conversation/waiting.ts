/**
 * What a person sees while their message waits to reach the agent: behind
 * other work in the chat, for its voice to be transcribed, or for the chat's
 * session to open. The agent's reply takes the note over where it stands; a
 * message that joins running work, whose reply is up already, leaves none. In
 * bot mode there is no note: the bot is typing.
 */
import type { MessageResponder, OutboundStream } from "../core/channel.js";
import type { Invocation } from "./invocation.js";
import { Typing } from "./typing.js";

export const queuedNote = "Queued behind earlier work…";
export const answerNote =
  "Your message waits until the question above is answered, or the work that asks it is stopped.";
export const restartingNote = "Waiting for the providers to restart…";
export const transcribingNote = "Transcribing…";
/** Nothing of it had reached the agent as Wirebot stopped. */
export const sendAgain = "Wirebot is stopping. Send this again once it runs.";

export class WaitingNote {
  /** The message's, whose reply starts as the note. */
  public readonly invocation: Invocation;
  readonly #responder: MessageResponder | undefined;
  readonly #typing: Typing | undefined;
  /** In bot mode, where it has no note. */
  #isWaiting = false;
  #stream: OutboundStream | undefined;

  public constructor(invocation: Invocation, botMode: boolean) {
    const { responder } = invocation;
    this.#responder = responder;
    this.#typing = botMode ? new Typing(() => responder) : undefined;
    this.invocation =
      responder === undefined || botMode
        ? invocation
        : {
            ...invocation,
            responder: {
              createStream: () => this.takeOver() ?? responder.createStream(),
              sendText: async (text, options) => await responder.sendText(text, options),
              ask: async (question, signal) => await responder.ask(question, signal),
            },
          };
  }

  /** Without a summary the note is the "Thinking…" a reply starts with. */
  public show(summary?: string): void {
    if (this.#typing !== undefined) {
      this.#isWaiting = true;
      // What it waits for can take long, and nobody writes meanwhile.
      if (summary === undefined) this.#typing.start();
      else if (summary !== transcribingNote) this.#typing.stop();
      return;
    }
    this.#stream ??= this.#responder?.createStream();
    this.#stream?.show({
      ...(summary === undefined ? {} : { summary }),
      actions: [],
      plan: [],
    });
  }

  /** The message waits no more: a note no reply took over says `word`, or goes without one. */
  public end(word = ""): void {
    this.#typing?.stop();
    const stream = this.#isWaiting && word ? this.#responder?.createStream() : this.#stream;
    this.#isWaiting = false;
    this.#stream = undefined;
    void stream?.complete(word).catch(() => undefined);
  }

  /** The note's stream, as a reply's. */
  private takeOver(): OutboundStream | undefined {
    const stream = this.#stream;
    this.#stream = undefined;
    return stream;
  }
}
