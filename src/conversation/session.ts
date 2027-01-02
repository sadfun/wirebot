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
import { isRequestCancelled, notAsked } from "../acp/errors.js";
import { known } from "../acp/known.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import { askedInPassing } from "./form.js";
import { answerElicitation, answerPermission, type Exchange } from "./interaction.js";
import type { Invocation } from "./invocation.js";
import { type FinishedReply, type RenderContext, ReplyView, silentStream } from "./reply.js";
import type { Incoming } from "./transcript.js";
import type { WorkSoFar } from "./work-log.js";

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
  /** The agent took in words sent with `prompt`. */
  accepted(said: Incoming, invocation: Invocation): void;
  /** The person answered the agent's questions. */
  answered(exchanges: readonly Exchange[], invocation: Invocation): void;
  /** A reply ended: delivered, stopped or failed. */
  replied(reply: FinishedReply, invocation: Invocation): void;
  /** The session's options are not what they were. */
  configured(): void;
  /**
   * The session cannot go on as it is: the agent's process ended, or the
   * agent failed its work or a message and may have stopped the session
   * (Claude's adapter keeps a stopped one until it is resumed). Its next use
   * resumes it.
   */
  ended(): void;
}

/** As `Agents.ownCheckAnswer`, for the session's agent. */
type OwnCheckAnswer = (
  request: RequestPermissionRequest,
  options: readonly SessionConfigOption[],
) => string | undefined;

interface Pending {
  readonly invocation: Invocation;
  readonly said: Incoming;
}

/** What a session was told beside the words of a message. */
export interface Briefed {
  /** How much of its chat it has been given. */
  readonly upTo: number;
  /** The instructions it was given, when they were not those it had. */
  readonly instructions: string | undefined;
}

/** A message on its way to the agent. */
export interface Sent {
  /** The reply the message opened, when the agent was not working. */
  readonly view: ReplyView | undefined;
  /** Settles once the agent has taken the message in: false when a stop cancelled it first. */
  readonly taken: Promise<boolean>;
}

/** How long an agent may take to begin telling how what it ran in the background ended. */
const reportingMs = 30_000;

export class LiveSession implements SessionListener {
  public readonly ref: SessionRef;
  public readonly agent: AcpAgent;
  public readonly origin: SessionOrigin;
  public availableCommands: readonly AvailableCommand[] = [];
  /** Whether the session has its title; a new one gets it from its first message. */
  public titled = true;
  /** New, and no message has reached its agent: an agent keeps nothing of such a session once it is closed. */
  public unused = false;
  /** Its options are a scheduled run's for now, not its own. */
  public lent = false;
  /** What went along with messages the agent may not have taken in yet, so that the next brings no more of it. */
  public briefed: Briefed | undefined;
  readonly #render: RenderContext;
  readonly #events: SessionEvents;
  readonly #ownCheckAnswer: OwnCheckAnswer;
  #configOptions: readonly SessionConfigOption[] = [];
  /** Messages sent and not yet taken in: the agent may hold one until its work ends. */
  readonly #pending: Pending[] = [];
  /** The agent's questions the chat has open, each with what withdraws it. */
  readonly #questions = new Set<AbortController>();
  readonly #idleWaiters: (() => void)[] = [];
  readonly #freeWaiters: (() => void)[] = [];
  #state: StateUpdate["state"] = "idle";
  #view: ReplyView | undefined;
  /** Replies the agent has finished, still being delivered. */
  #delivering = 0;
  /** Settles once they are delivered and on record. */
  #delivered: Promise<void> = Promise.resolve();
  /** The chat that last talked here, for work the agent starts on its own. */
  #last: Invocation = {};
  /** Since when nothing has been sent here and no work has run. */
  #quietSince = Date.now();
  /** Work has begun that `#quietSince` does not know the end of. */
  #worked = false;
  #background = false;
  /** What ran in the background has ended, and the agent may be about to tell of it. */
  #owesReport = false;
  /** Until when it may, once it is idle. */
  #reporting: NodeJS.Timeout | undefined;
  /** The session is being opened anew: what is sent meanwhile waits for it. */
  #reopening: Promise<void> | undefined;

  public constructor(
    agent: AcpAgent,
    sessionId: string,
    origin: SessionOrigin,
    render: RenderContext,
    events: SessionEvents,
    ownCheckAnswer: OwnCheckAnswer,
  ) {
    this.agent = agent;
    this.ref = { agent: agent.id, sessionId };
    this.origin = origin;
    this.#render = render;
    this.#events = events;
    this.#ownCheckAnswer = ownCheckAnswer;
  }

  /** Whether the agent's process ended in the middle of something. */
  public cutShort = false;

  /** Whether the agent is working on something shown here, or its reply is still on its way. */
  public get busy(): boolean {
    return this.#view !== undefined || this.#pending.length > 0 || this.#delivering > 0;
  }

  /**
   * Whether closing the session would end nothing: no work, none that runs on
   * in the background (a command, a subagent), and no question of the agent's
   * open to the person.
   */
  public get free(): boolean {
    return (
      !this.busy && !this.#background && this.#questions.size === 0 && this.#reopening === undefined
    );
  }

  /** Whether its work waits for the person: a permission, an answer. */
  public get waitsForPerson(): boolean {
    return this.busy && this.#state === "requires_action";
  }

  /** Whether work it left behind, a command or a subagent, may yet have the agent go on by itself. */
  public get runsOn(): boolean {
    return this.#background;
  }

  /** What the agent has done so far in the work it is at; undefined when it is at none. */
  public get soFar(): WorkSoFar | undefined {
    return this.#view?.soFar;
  }

  /** Who the agent is working for now. */
  public get invocation(): Invocation {
    return this.#view?.invocation ?? {};
  }

  public get configOptions(): readonly SessionConfigOption[] {
    return this.#configOptions;
  }

  public set configOptions(options: readonly SessionConfigOption[]) {
    this.#configOptions = options;
    this.#events.configured();
  }

  /** How long the session has been quiet; zero while it is busy. */
  public get quietFor(): number {
    return this.busy ? 0 : Date.now() - this.#quietSince;
  }

  /** The session is about to be used. */
  public touch(): void {
    this.#quietSince = Date.now();
  }

  /**
   * Send a message. It opens a reply when the agent is not working;
   * otherwise the agent takes it into its work, or after it, and the reply
   * follows it. Resolves once the message is on its way, or has failed on it:
   * messages sent one after another reach the agent in that order.
   */
  public async prompt(
    prompt: readonly ContentBlock[],
    said: Incoming,
    invocation: Invocation,
  ): Promise<Sent> {
    const pending: Pending = { invocation, said };
    this.#pending.push(pending);
    this.#worked = true;
    const view = this.#view === undefined ? this.open(invocation) : undefined;
    try {
      await this.#reopening;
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
      return { view, taken: this.refused(pending, view, error) };
    }
  }

  /** Withdraw the agent's open questions; false when it asks nothing. */
  public withdraw(): boolean {
    const asking = this.#questions.size > 0;
    for (const question of this.#questions) question.abort();
    return asking;
  }

  /**
   * Stop the agent's current work and withdraw its questions; messages it
   * holds fail as cancelled. What it runs in the background ends only as the
   * session closes. False when there is nothing of all that.
   */
  public async cancel(): Promise<boolean> {
    const asking = this.withdraw();
    if (!this.busy) return asking || this.runsOn;
    await (await this.agent.context()).notify("session/cancel", { sessionId: this.ref.sessionId });
    return true;
  }

  public async idle(): Promise<void> {
    if (!this.busy) return;
    await new Promise<void>((resolve) => this.#idleWaiters.push(resolve));
  }

  /**
   * Open the session anew with `opening` as soon as it is free: at once, or
   * when what it works on, runs or asks has ended and been told of. Whatever is
   * sent while it opens waits, and goes to the session as it then is.
   */
  public async reopen(opening: () => Promise<void>): Promise<void> {
    while (!this.free || this.#owesReport) {
      await new Promise<void>((resolve) => this.#freeWaiters.push(resolve));
    }
    const reopening = opening();
    this.#reopening = reopening;
    try {
      await reopening;
    } finally {
      this.#reopening = undefined;
      this.settle();
    }
  }

  /** Settles once the session is open, for what is asked of it beside prompts. */
  public async opened(): Promise<void> {
    await this.#reopening;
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
    const answer = this.#ownCheckAnswer(request, this.configOptions);
    if (answer !== undefined) throw notAsked(answer);
    const { asks } = this.asker;
    return await this.asking(signal, async (open) => await answerPermission(asks, request, open));
  }

  public async elicitation(
    request: CreateElicitationRequest,
    signal: AbortSignal,
  ): Promise<CreateElicitationResponse> {
    const invocation = this.asker;
    if (invocation.asks !== undefined && askedInPassing(request)) {
      this.#view?.askedApart(questionOf(request.message));
    }
    return await this.asking(
      signal,
      async (open) =>
        await answerElicitation(invocation.asks, request, open, (exchanges) =>
          this.#events.answered(exchanges, invocation),
        ),
    );
  }

  public disconnected(error: Error): void {
    this.#state = "unknown";
    this.#background = false;
    this.#owesReport = false;
    this.cutShort = this.#view !== undefined || this.#pending.length > 0;
    const view = this.#view;
    this.#view = undefined;
    const reply = view?.fail(error);
    this.#pending.length = 0;
    this.settle();
    if (view !== undefined && reply !== undefined) {
      this.afterDelivered(() => this.#events.replied(reply, view.invocation));
    }
    this.#events.ended();
  }

  /** Whom the agent asks now: who it works for, or who last talked here, for a question asked in passing. */
  private get asker(): Invocation {
    return this.#view?.invocation ?? this.#last;
  }

  /** Keep a question open until it is answered; a stop, or the agent, withdraws it. */
  private async asking<T>(signal: AbortSignal, ask: (open: AbortSignal) => Promise<T>): Promise<T> {
    const question = new AbortController();
    this.#questions.add(question);
    try {
      return await ask(AbortSignal.any([signal, question.signal]));
    } finally {
      this.#questions.delete(question);
      this.settle();
    }
  }

  /**
   * The message did not reach the agent: the reply it opened shows why (unless
   * it already ended, as when the agent's process did), or else the caller.
   */
  private async refused(
    pending: Pending,
    view: ReplyView | undefined,
    error: unknown,
  ): Promise<never> {
    this.forget(pending);
    if (this.#view === view) this.#view = undefined;
    view?.fail(error instanceof Error ? error : new Error(errorMessage(error)));
    this.settle();
    this.letGo();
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
      this.deliver(view, { state: "idle", stopReason: "cancelled" });
    }
    this.settle();
    return false;
  }

  /** The agent took a message in: the reply now answers it. */
  private taken(pending: Pending): true {
    this.unused = false;
    this.forget(pending);
    // A scheduled run's turn is over with its run: what the agent does later is the chat's.
    if (pending.invocation.run === undefined) this.#last = pending.invocation;
    if (this.#view?.answered === true && this.#view.invocation !== pending.invocation) {
      // The agent had answered already and goes on with this message: that answer is a reply of
      // its own.
      const answer = this.#view;
      this.#view = undefined;
      this.deliver(answer, { state: "idle", stopReason: "end_turn" });
    }
    this.afterDelivered(() => this.#events.accepted(pending.said, pending.invocation));
    if (this.#view === undefined) {
      // Held until the work before it ended: the work it starts now is its reply,
      // whether or not the agent has reported it running yet.
      this.open(pending.invocation);
    } else if (this.#view.invocation !== pending.invocation) {
      // Taken into running work: its reply answers this message now.
      this.#view.invocation = pending.invocation;
      void pending.invocation.acknowledge?.().catch(() => undefined);
    }
    this.settle();
    return true;
  }

  private state(received: StateUpdate): void {
    // One that opens anew tells where it stands, which is nowhere: it was free.
    if (this.#reopening !== undefined) return;
    const update = known(received, "state");
    const previous = this.#state;
    this.#state = update.state;
    const ranOn = this.#background;
    this.#background = Array.isArray(update.background) && update.background.length > 0;
    if (ranOn && !this.#background) {
      this.#owesReport = true;
      this.touch();
    }
    this.awaitReport(update.state === "idle");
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
      if (view !== undefined) this.deliver(view, update);
    }
    if (update.state === "running" && previous === "requires_action") {
      this.#view?.setStatus(undefined);
    }
    this.settle();
  }

  /** Give an agent that is idle again its time to tell how its background work ended. */
  private awaitReport(isIdle: boolean): void {
    clearTimeout(this.#reporting);
    if (!this.#owesReport || !isIdle) return;
    this.#reporting = setTimeout(() => {
      this.#owesReport = false;
      this.settle();
    }, reportingMs);
    this.#reporting.unref();
  }

  /** Show the agent's work in a new reply; the reply keeps what arrives before it is up. */
  private open(invocation: Invocation): ReplyView {
    const view = new ReplyView(
      invocation.responder?.createStream() ?? silentStream,
      invocation,
      this.#render,
    );
    this.#view = view;
    this.#worked = true;
    void view
      .start()
      .catch((error: unknown) => this.#render.logger.warn("Could not show a reply", { error }));
    return view;
  }

  /** Deliver a finished reply after those before it: a file takes longer than the next one's words. */
  private deliver(view: ReplyView, idle: Extract<StateUpdate, { state: "idle" }>): void {
    this.#delivering += 1;
    this.#delivered = this.#delivered.then(async () => {
      const reply = await view.finish(idle);
      this.#delivering -= 1;
      // On record before anyone who waits for the session to be idle goes on.
      if (reply !== undefined) this.#events.replied(reply, view.invocation);
      this.settle();
      if (idle.stopReason === "error") this.letGo();
    });
  }

  /** Note what came after the replies being delivered once they are on record. */
  private afterDelivered(note: () => void): void {
    if (this.#delivering === 0) note();
    else this.#delivered = this.#delivered.then(note);
  }

  /** After a failure: closed and resumed, the session is sound again. Not while that would end something. */
  private letGo(): void {
    if (this.free) this.#events.ended();
  }

  private forget(pending: Pending): void {
    const index = this.#pending.indexOf(pending);
    if (index >= 0) this.#pending.splice(index, 1);
  }

  /** Let go on whoever waits for the session to end its work, or all it holds. */
  private settle(): void {
    if (!this.busy) {
      if (this.#worked) this.#quietSince = Date.now();
      this.#worked = false;
      for (const resolve of this.#idleWaiters.splice(0)) resolve();
    }
    if (!this.free || this.#owesReport) return;
    for (const resolve of this.#freeWaiters.splice(0)) resolve();
  }
}

/** The question itself, of a form's message that also counts the others: `Which one? (+2 more)`. */
function questionOf(message: string): string {
  return message.replace(/ \(\+\d+ more\)$/u, "");
}
