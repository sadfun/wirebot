/**
 * One ACP session as a chat sees it. Prompts go to the agent whenever they
 * arrive: ACP lets the agent take a message while it works, folding it into
 * the running work or holding it for later. The session only decides where
 * the agent's work is shown: in a reply for the message that started it,
 * which follows each message the agent takes in while it works.
 */
import type {
  AvailableCommand,
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionUpdate,
  StateUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { AcpAgent, SessionListener } from "../acp/agent.js";
import { isRequestCancelled } from "../acp/errors.js";
import { known } from "../acp/known.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import { answerElicitation, answerPermission } from "./interaction.js";
import type { Asking, Invocation } from "./invocation.js";
import { type RenderContext, ReplyView, silentStream } from "./reply.js";

export interface SessionRef {
  readonly agent: string;
  readonly sessionId: string;
}

export function sessionKey(ref: SessionRef): string {
  return `${ref.agent}/${ref.sessionId}`;
}

/** The agent of records Wirebot wrote before ACP, when it ran Codex alone. */
export const preAcpAgent = "codex";

/** A session as kept in records outside the agent; a bare id is from before ACP. */
export function parseSessionKey(key: string): SessionRef {
  const slash = key.indexOf("/");
  return slash < 0
    ? { agent: preAcpAgent, sessionId: key }
    : { agent: key.slice(0, slash), sessionId: key.slice(slash + 1) };
}

/** The chat a session belongs to. */
export interface SessionOrigin {
  readonly conversationKey: string;
  readonly connector: string;
}

export interface SessionEvents {
  /** The agent took in a message sent with `prompt`. */
  accepted(text: string, invocation: Invocation): void;
  /** A reply was delivered. */
  replied(text: string, invocation: Invocation): void;
  /**
   * The session cannot go on as it is: the agent's process ended, or the
   * agent failed its work or a message and may have stopped the session
   * (Claude's adapter keeps a stopped one until it is resumed). Its next use
   * resumes it.
   */
  ended(): void;
}

interface Pending {
  readonly invocation: Invocation;
  readonly text: string;
}

/** A message on its way to the agent. */
export interface Sent {
  /** The reply the message opened, when the agent was not working. */
  readonly view: ReplyView | undefined;
  /** Settles once the agent has taken the message in: false when a stop cancelled it first. */
  readonly taken: Promise<boolean>;
}

const acknowledgement = "👀";

export class LiveSession implements SessionListener {
  public readonly ref: SessionRef;
  public readonly agent: AcpAgent;
  public readonly origin: SessionOrigin;
  public configOptions: readonly SessionConfigOption[] = [];
  public availableCommands: readonly AvailableCommand[] = [];
  /** Whether the session has its title; a new one gets it from its first message. */
  public titled = true;
  readonly #render: RenderContext;
  readonly #events: SessionEvents;
  /** Messages sent and not yet taken in: the agent may hold one until its work ends. */
  readonly #pending: Pending[] = [];
  readonly #idleWaiters: (() => void)[] = [];
  #state: StateUpdate["state"] = "idle";
  #view: ReplyView | undefined;
  /** Replies the agent has finished, still being delivered. */
  #delivering = 0;
  /** The chat that last talked here, for work the agent starts on its own. */
  #last: Invocation = {};
  /** Since when nothing has been sent here and no work has run. */
  #quietSince = Date.now();
  #background = false;

  public constructor(
    agent: AcpAgent,
    sessionId: string,
    origin: SessionOrigin,
    render: RenderContext,
    events: SessionEvents,
  ) {
    this.agent = agent;
    this.ref = { agent: agent.id, sessionId };
    this.origin = origin;
    this.#render = render;
    this.#events = events;
  }

  /** Whether the agent is working on something shown here, or its reply is still on its way. */
  public get busy(): boolean {
    return this.#view !== undefined || this.#pending.length > 0 || this.#delivering > 0;
  }

  /** Who the agent is working for now. */
  public get invocation(): Invocation {
    return this.#view?.invocation ?? {};
  }

  /** Whom the agent's questions go to now. */
  private get asks(): Asking | undefined {
    return this.invocation.responder ?? this.invocation.asks;
  }

  /** How long the session has been quiet; zero while it is busy. */
  public get quietFor(): number {
    return this.busy ? 0 : Date.now() - this.#quietSince;
  }

  /**
   * Whether the agent last reported work that runs on after its turn, such as
   * a command or a subagent in the background: closing the session stops it.
   */
  public get background(): boolean {
    return this.#background;
  }

  /** The session is about to be used. */
  public touch(): void {
    this.#quietSince = Date.now();
  }

  /**
   * Send a message. It opens a reply when the agent is not working;
   * otherwise the agent takes it into its work, or after it, and the reply
   * follows it. Resolves once the message is on its way: messages sent one
   * after another reach the agent in that order.
   */
  public async prompt(
    prompt: readonly ContentBlock[],
    text: string,
    invocation: Invocation,
  ): Promise<Sent> {
    const pending: Pending = { invocation, text };
    this.#pending.push(pending);
    const view = this.#view === undefined ? this.open(invocation) : undefined;
    try {
      const context = await this.agent.context();
      // ACP answers a prompt once the agent has taken the message in.
      const response = context.request("session/prompt", {
        sessionId: this.ref.sessionId,
        prompt: [...prompt],
      });
      const taken = response.then(
        () => this.taken(pending),
        (error: unknown) =>
          isRequestCancelled(error)
            ? this.stopped(pending, view)
            : this.refused(pending, view, error),
      );
      return { view, taken };
    } catch (error) {
      return this.refused(pending, view, error);
    }
  }

  /** Stop the agent's current work; messages it holds fail as cancelled. */
  public async cancel(): Promise<boolean> {
    if (!this.busy) return false;
    await (await this.agent.context()).notify("session/cancel", { sessionId: this.ref.sessionId });
    return true;
  }

  public async idle(): Promise<void> {
    if (!this.busy) return;
    await new Promise<void>((resolve) => this.#idleWaiters.push(resolve));
  }

  public update(update: SessionUpdate): void {
    const event = known(update, "sessionUpdate");
    switch (event.sessionUpdate) {
      case "state_update":
        this.state(event);
        return;
      case "config_option_update":
        this.configOptions = event.configOptions;
        return;
      case "available_commands_update":
        this.availableCommands = event.availableCommands;
        return;
      default:
        this.#view?.apply(update);
    }
  }

  public async permission(
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    return await answerPermission(this.asks, request, signal);
  }

  public async elicitation(
    request: CreateElicitationRequest,
    signal: AbortSignal,
  ): Promise<CreateElicitationResponse> {
    return await answerElicitation(this.asks, request, signal);
  }

  public disconnected(error: Error): void {
    this.#state = "unknown";
    const view = this.#view;
    this.#view = undefined;
    view?.fail(error);
    this.#pending.length = 0;
    this.settle();
    this.#events.ended();
  }

  /**
   * The message did not reach the agent: the reply it opened shows why (unless
   * it already ended, as when the agent's process did), or else the caller.
   */
  private refused(pending: Pending, view: ReplyView | undefined, error: unknown): never {
    this.forget(pending);
    if (this.#view === view) this.#view = undefined;
    view?.fail(error instanceof Error ? error : new Error(errorMessage(error)));
    this.settle();
    if (!this.busy) this.#events.ended();
    if (view === undefined) throw error;
    throw new BridgeError(errorMessage(error), "REPORTED", { cause: error });
  }

  /**
   * A stop cancelled the message before the agent took it in: its work ends
   * as stopped work does, and the session goes on as it is.
   */
  private stopped(pending: Pending, view: ReplyView | undefined): false {
    this.forget(pending);
    // Unless the agent's own idle already delivered it.
    if (view !== undefined && this.#view === view) {
      this.#view = undefined;
      void this.deliver(view, { state: "idle", stopReason: "cancelled" });
    }
    this.settle();
    return false;
  }

  /** The agent took a message in: the reply now answers it. */
  private taken(pending: Pending): true {
    this.forget(pending);
    if (pending.invocation.responder !== undefined) this.#last = pending.invocation;
    this.#events.accepted(pending.text, pending.invocation);
    if (this.#view === undefined) {
      // Held until the work before it ended: the work it starts now is its reply,
      // whether or not the agent has reported it running yet.
      this.open(pending.invocation);
    } else if (this.#view.invocation !== pending.invocation) {
      // Taken into running work: its reply answers this message now.
      this.#view.invocation = pending.invocation;
      void pending.invocation.react?.(acknowledgement).catch(() => undefined);
    }
    this.settle();
    return true;
  }

  private state(received: StateUpdate): void {
    const update = known(received, "state");
    const previous = this.#state;
    this.#state = update.state;
    this.#background = Array.isArray(update.background) && update.background.length > 0;
    if (update.state === "running" && this.#view === undefined) {
      // Work the agent started without a message of ours, or before taking it in.
      this.open(this.#pending[0]?.invocation ?? this.#last);
    } else if (update.state === "requires_action") {
      this.#view?.setStatus("Waiting for you…");
    } else if (update.state === "idle" && previous !== "idle") {
      // A repeated idle is a snapshot, not the end of new work; any other state
      // before it, `unknown` too, was work that has now ended.
      const view = this.#view;
      this.#view = undefined;
      if (view !== undefined) void this.deliver(view, update);
      this.settle();
    }
    if (update.state === "running" && previous === "requires_action") {
      this.#view?.setStatus(undefined);
    }
  }

  /** Show the agent's work in a new reply; the reply keeps what arrives before it is up. */
  private open(invocation: Invocation): ReplyView {
    const view = new ReplyView(
      invocation.responder?.createStream() ?? silentStream,
      invocation,
      this.#render,
    );
    this.#view = view;
    void view
      .start()
      .catch((error: unknown) => this.#render.logger.warn("Could not show a reply", { error }));
    return view;
  }

  private async deliver(
    view: ReplyView,
    idle: Extract<StateUpdate, { state: "idle" }>,
  ): Promise<void> {
    this.#delivering += 1;
    try {
      await view.finish(idle);
    } finally {
      this.#delivering -= 1;
      this.settle();
    }
    if (idle.stopReason === "error" && !this.busy) this.#events.ended();
    const reply = await view.result.promise.catch(() => undefined);
    if (reply !== undefined && reply.text.length > 0)
      this.#events.replied(reply.text, view.invocation);
  }

  private forget(pending: Pending): void {
    const index = this.#pending.indexOf(pending);
    if (index >= 0) this.#pending.splice(index, 1);
  }

  private settle(): void {
    if (this.busy) return;
    this.#quietSince = Date.now();
    for (const resolve of this.#idleWaiters.splice(0)) resolve();
  }
}
