import type { MessageResponder, ProviderReference } from "../core/channel.js";

/** Who a piece of agent work is for, and how to reach them. */
export interface Invocation {
  /** The chat to answer in; undefined when nobody is watching (a scheduled run, a consultation). */
  readonly responder?: MessageResponder | undefined;
  /** React to the message the work answers. */
  readonly react?: ((reaction: string) => Promise<void>) | undefined;
  readonly owner?: ProviderReference | undefined;
  readonly deliveryTarget?: ProviderReference | undefined;
  /** The scheduled run the work is, whose messages say so. */
  readonly run?: ScheduledRunName | undefined;
}

export interface ScheduledRunName {
  readonly id: string;
  /** The schedule's name. */
  readonly name: string;
}
