/**
 * What a person sees while their message waits to reach the agent: behind
 * other work in the chat, for its voice to be transcribed, or for the chat's
 * session to open. The agent's reply takes the note over where it stands; a
 * message that joins running work, whose reply is up already, leaves none.
 */
import type { MessageResponder, OutboundStream, ProgressSnapshot } from "../core/channel.js";
import type { Invocation } from "./invocation.js";

export const queuedNote = "Queued behind earlier work…";
export const answerNote =
  "Your message waits until the question above is answered, or the work that asks it is stopped.";
export const restartingNote = "Waiting for the providers to restart…";
export const transcribingNote = "Transcribing…";

export class WaitingNote {
  /** The message's, whose reply starts as the note. */
  public readonly invocation: Invocation;
  readonly #responder: MessageResponder | undefined;
  #stream: OutboundStream | undefined;

  public constructor(invocation: Invocation) {
    const { responder } = invocation;
    this.#responder = responder;
    this.invocation =
      responder === undefined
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
    const progress = progressOf(summary);
    if (this.#stream !== undefined) {
      this.#stream.setProgress(progress);
      return;
    }
    this.#stream = this.#responder?.createStream();
    void this.#stream?.start(progress).catch(() => undefined);
  }

  /** The message waits no more: a note no reply took over says `word`, or goes without one. */
  public end(word = ""): void {
    const stream = this.#stream;
    this.#stream = undefined;
    void stream?.complete(word).catch(() => undefined);
  }

  /** The note's stream as a reply's, which is up already. */
  private takeOver(): OutboundStream | undefined {
    const stream = this.#stream;
    if (stream === undefined) return undefined;
    this.#stream = undefined;
    return {
      start: async (progress) => stream.setProgress(progress ?? progressOf()),
      setProgress: (progress) => stream.setProgress(progress),
      appendFinal: (delta) => stream.appendFinal(delta),
      clearFinal: () => stream.clearFinal?.(),
      complete: async (text, attachments) => await stream.complete(text, attachments),
      fail: async (message) => await stream.fail(message),
    };
  }
}

function progressOf(summary?: string): ProgressSnapshot {
  return { ...(summary === undefined ? {} : { summary }), actions: [], plan: [] };
}
