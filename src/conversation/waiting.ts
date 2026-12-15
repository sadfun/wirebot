/**
 * What a person sees while their message waits to reach the agent: behind
 * other work in the chat, or for its voice to be transcribed. The note goes
 * once the message is on its way, and the agent's reply takes over.
 */
import type { OutboundStream } from "../core/channel.js";
import type { Invocation } from "./invocation.js";

export const queuedNote = "Queued behind earlier work…";
export const transcribingNote = "Transcribing…";

export class WaitingNote {
  readonly #invocation: Invocation;
  #stream: OutboundStream | undefined;

  public constructor(invocation: Invocation) {
    this.#invocation = invocation;
  }

  public show(summary: string): void {
    const progress = { summary, actions: [], plan: [] };
    if (this.#stream !== undefined) {
      this.#stream.setProgress(progress);
      return;
    }
    this.#stream = this.#invocation.responder?.createStream();
    void this.#stream?.start(progress).catch(() => undefined);
  }

  /** The message is on its way: the note goes without a word. */
  public end(): void {
    void this.#stream?.complete("").catch(() => undefined);
  }
}
