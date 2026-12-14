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
import { known } from "../acp/known.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import { answerElicitation, answerPermission } from "./interaction.js";
import type { Invocation } from "./invocation.js";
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
}

interface Pending {
  readonly invocation: Invocation;
  readonly text: string;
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
  /** The chat that last talked here, for work the agent starts on its own. */
  #last: Invocation = {};
  /** The id the agent gave the last message it took in. */
  #lastMessageId: string | undefined;
  /** Settles once the session is open on the agent's current connection. */
  #opened: Promise<void> | undefined;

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

  /**
   * Open the session on the agent's current connection with `open`, unless
   * it is open there already, or opening.
   */
  public async ensureOpen(open: () => Promise<void>): Promise<void> {
    if (this.#opened === undefined) {
      const opening = open().catch((error: unknown) => {
        if (this.#opened === opening) this.#opened = undefined;
        throw error;
      });
      this.#opened = opening;
    }
    await this.#opened;
  }

  /** Whether the agent is working on something shown here. */
  public get busy(): boolean {
    return this.#view !== undefined || this.#pending.length > 0;
  }

  /** Who the agent is working for now, or last worked for. */
  public get invocation(): Invocation {
    return this.#view?.invocation ?? this.#last;
  }

  public get lastMessageId(): string | undefined {
    return this.#lastMessageId;
  }

  /**
   * Send a message. It opens a reply when the agent is idle; otherwise the
   * agent takes it into its work, or after it, and the reply follows it.
   * Resolves with the reply the message opened, if it opened one.
   */
  public async prompt(
    prompt: readonly ContentBlock[],
    text: string,
    invocation: Invocation,
    idempotencyKey?: string,
  ): Promise<ReplyView | undefined> {
    const view = this.#view === undefined ? await this.open(invocation) : undefined;
    const pending: Pending = { invocation, text };
    this.#pending.push(pending);
    try {
      const context = await this.agent.context();
      // ACP answers a prompt once the agent has taken the message in.
      const response = await context.request("session/prompt", {
        sessionId: this.ref.sessionId,
        prompt: [...prompt],
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      });
      this.taken(pending, response.messageId);
      return view;
    } catch (error) {
      this.forget(pending);
      this.settle();
      if (view === undefined || this.#view !== view) throw error;
      // The reply shows the failure; the caller need not report it again.
      this.#view = undefined;
      view.fail(error instanceof Error ? error : new Error(errorMessage(error)));
      throw new BridgeError(errorMessage(error), "REPORTED", { cause: error });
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
    return await answerPermission(this.#view?.invocation.responder, request, signal);
  }

  public async elicitation(
    request: CreateElicitationRequest,
    signal: AbortSignal,
  ): Promise<CreateElicitationResponse> {
    return await answerElicitation(this.#view?.invocation.responder, request, signal);
  }

  public disconnected(error: Error): void {
    this.#opened = undefined;
    this.#state = "unknown";
    const view = this.#view;
    this.#view = undefined;
    view?.fail(error);
    this.#pending.length = 0;
    this.settle();
  }

  /** The agent took a message in: the reply now answers it. */
  private taken(pending: Pending, messageId: string): void {
    this.forget(pending);
    this.#lastMessageId = messageId;
    if (pending.invocation.responder !== undefined) this.#last = pending.invocation;
    this.#events.accepted(pending.text, pending.invocation);
    // Taken into running work: its reply answers this message now. Otherwise
    // the work it starts opens a reply when the agent reports it running.
    if (this.#view !== undefined && this.#view.invocation !== pending.invocation) {
      this.#view.invocation = pending.invocation;
      void pending.invocation.react?.(acknowledgement).catch(() => undefined);
    }
    this.settle();
  }

  private state(received: StateUpdate): void {
    const update = known(received, "state");
    const previous = this.#state;
    this.#state = update.state;
    if (update.state === "running" && this.#view === undefined) {
      // Work the agent started without a message of ours, or before taking it in.
      void this.open(this.#pending[0]?.invocation ?? this.#last);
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

  private async open(invocation: Invocation): Promise<ReplyView> {
    const view = new ReplyView(
      invocation.responder?.createStream() ?? silentStream,
      invocation,
      this.#render,
    );
    this.#view = view;
    await view.start();
    return view;
  }

  private async deliver(
    view: ReplyView,
    idle: Extract<StateUpdate, { state: "idle" }>,
  ): Promise<void> {
    await view.finish(idle);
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
    for (const resolve of this.#idleWaiters.splice(0)) resolve();
  }
}
