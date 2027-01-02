/**
 * The messenger's own sign that the bot is typing. In bot mode it is all a
 * person sees of an agent that is about to write to them. A messenger lets go
 * of it after a few seconds, so it is shown again until the agent has written,
 * or has turned to something else.
 */
import type { MessageResponder } from "../core/channel.js";

/** Telegram shows it for five seconds, Discord for ten. */
const repeatMs = 4_000;

export class Typing {
  /** Where it is shown; undefined when nobody is watching. */
  readonly #responder: () => MessageResponder | undefined;
  #repeating: NodeJS.Timeout | undefined;

  public constructor(responder: () => MessageResponder | undefined) {
    this.#responder = responder;
  }

  public start(): void {
    if (this.#repeating !== undefined) return;
    const show = (): void =>
      void this.#responder()
        ?.showTyping?.()
        .catch(() => undefined);
    show();
    this.#repeating = setInterval(show, repeatMs);
    this.#repeating.unref();
  }

  public stop(): void {
    clearInterval(this.#repeating);
    this.#repeating = undefined;
  }
}
