import type { MessageResponder, ProviderReference } from "../core/channel.js";
import type { Asking } from "../core/questions.js";

/** Who a piece of agent work is for, and how to reach them. */
export interface Invocation {
  /** The chat to answer in; undefined when nobody is watching (a scheduled run, a hidden task). */
  readonly responder?: MessageResponder | undefined;
  /** Whom the agent asks; undefined when nobody can be. */
  readonly asks?: Asking | undefined;
  /** Mark the message the work answers as taken in. */
  readonly acknowledge?: (() => Promise<void>) | undefined;
  /** The person; undefined for a guest's work, which is for nobody Wirebot could write to later. */
  readonly owner?: ProviderReference | undefined;
  /** The owner's name, as people in the chat know them. */
  readonly ownerName?: string | undefined;
  /** The person's chat the work is for, when its session is in another: a hidden task's. */
  readonly personChat?: string | undefined;
  /** The scheduled run the work is, whose messages say so. */
  readonly run?: ScheduledRunName | undefined;
  /** It is a command of the agent's own, which the agent's harness may answer instead of the agent. */
  readonly isCommand?: boolean | undefined;
  /** What `Turns` knows its turn by, when that is neither its run nor its chat. */
  readonly turn?: string | undefined;
}

export interface ScheduledRunName {
  readonly id: string;
  /** The schedule's name. */
  readonly name: string;
  /** It has a session of its own; otherwise it goes on in one of the chat's. */
  readonly apart: boolean;
  /** The schedule's own model and effort, by their categories. */
  readonly options?: Readonly<Record<string, string | undefined>> | undefined;
}
