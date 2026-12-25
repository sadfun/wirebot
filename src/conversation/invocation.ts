import type { MessageResponder, ProviderReference } from "../core/channel.js";

/** Who a piece of agent work is for, and how to reach them. */
export interface Invocation {
  /** The chat to answer in; undefined when nobody is watching (a scheduled run, a hidden task). */
  readonly responder?: MessageResponder | undefined;
  /** Where the agent's questions go when there is no chat to answer in; undefined when nobody can be asked. */
  readonly asks?: Asking | undefined;
  /** React to the message the work answers. */
  readonly react?: ((reaction: string) => Promise<void>) | undefined;
  readonly owner?: ProviderReference | undefined;
  readonly deliveryTarget?: ProviderReference | undefined;
  /** The scheduled run the work is, whose messages say so. */
  readonly run?: ScheduledRunName | undefined;
}

/** What asking a person takes. */
export type Asking = Pick<MessageResponder, "askChoice" | "sendText">;

export interface ScheduledRunName {
  readonly id: string;
  /** The schedule's name. */
  readonly name: string;
}
