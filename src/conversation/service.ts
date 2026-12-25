/**
 * Chats and the agent sessions behind them: which session a chat is in,
 * sending its messages in order, switching agents and models, running
 * scheduled work without stepping on the user, and starting work one session
 * hands to another.
 */
import type {
  AvailableCommand,
  ContentBlock,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { SessionSetup } from "../acp/agent.js";
import { isSessionNotFound } from "../acp/errors.js";
import {
  chosenValue,
  findOption,
  type KnownOption,
  type OptionValue,
  valueName,
} from "../acp/options.js";
import type { Agents } from "../agents/registry.js";
import { type InboundAttachment, sameReference } from "../core/channel.js";
import type { ConversationStore } from "../core/conversation-store.js";
import type { WirebotSettings } from "../core/settings-store.js";
import { KeyedSerialQueue } from "../shared/async.js";
import { BridgeError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import type { VoiceTranscriber } from "../transcription/service.js";
import type { Invocation } from "./invocation.js";
import { isInlineImage, messageText, promptBlocks, type Said, withTranscripts } from "./prompt.js";
import type { FinishedReply } from "./reply.js";
import { type LiveSession, type Sent, type SessionRef, sessionKey } from "./session.js";
import type { OpenRequest, Sessions } from "./sessions.js";
import { queuedNote, transcribingNote, WaitingNote } from "./waiting.js";

type Lease = Readonly<{ release: () => void }>;

export interface ChatMessage {
  readonly conversationKey: string;
  readonly connector: string;
  readonly text: string;
  readonly syntheticText: boolean;
  readonly attachments: readonly InboundAttachment[];
  readonly invocation: Invocation;
  /** A guest's message gets a session of its own, discarded after the reply. */
  readonly guest: boolean;
  readonly context?: Readonly<Record<string, string>> | undefined;
}

/** The chat a session is opened for. */
export type ChatRequest = Pick<OpenRequest, "conversationKey" | "connector">;

export interface ScheduledTurn {
  readonly conversationKey: string;
  readonly connector: string;
  readonly prompt: string;
  /** A new session's title. */
  readonly title: string;
  /** The session a heartbeat continues; a cron run starts a new one. */
  readonly session: SessionRef | undefined;
  readonly invocation: Invocation;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  /** The lease's signal: a stop of the chat ends the run. */
  readonly signal: AbortSignal;
  /** Told the run's session before the run's prompt goes, so it can be continued however it ends. */
  started(session: SessionRef): Promise<void>;
}

/** Work one session hands to a session of its own. */
export interface HandOver {
  /** The chat it came from. */
  readonly from: string;
  /** The chat it runs in: one of its own, or the chat it came from. */
  readonly chat: ChatRequest;
  /** Whether the chat is its own: the session becomes the chat's. */
  readonly own: boolean;
  readonly agent: string;
  readonly options: Readonly<Record<string, OptionValue | undefined>>;
  /** The mode the session must have taken, such as read-only: refused when it did not. */
  readonly mode?: string | undefined;
  readonly instructions: string;
  readonly title: string;
  readonly task: string;
  readonly invocation: Invocation;
}

export interface HandedOver {
  readonly session: LiveSession;
  readonly reply: Promise<FinishedReply>;
}

export type BackgroundLease =
  | { readonly acquired: true; readonly release: () => void; readonly signal: AbortSignal }
  | { readonly acquired: false; readonly reason: string; readonly retryAt: Date };

export interface ModelChoice {
  readonly agent: string;
  readonly agentName: string;
  readonly option: KnownOption | undefined;
  /** The model in use, or a new session's. */
  readonly value: OptionValue | undefined;
  /** The same, as a person reads it. */
  readonly model: string | undefined;
}

export interface ModelChange {
  readonly kind: "changed" | "switched";
  readonly agentName: string;
}

export interface ConversationsOptions {
  readonly agents: Agents;
  readonly sessions: Sessions;
  readonly store: ConversationStore;
  readonly settings: () => WirebotSettings;
  readonly transcriber?: VoiceTranscriber | undefined;
  readonly logger: Logger;
}

/** A scheduled run waits this long after the user last wrote in its chat. */
const quietPeriodMs = 30_000;

export class Conversations {
  readonly #agents: Agents;
  readonly #sessions: Sessions;
  readonly #store: ConversationStore;
  readonly #settings: () => WirebotSettings;
  readonly #transcriber: VoiceTranscriber | undefined;
  readonly #logger: Logger;
  /**
   * Each chat's lane: a message holds it until it is on its way to the agent,
   * so messages arrive in order, and a scheduled run holds it while it runs.
   * The agent itself holds or folds in messages that arrive while it works.
   */
  readonly #lanes = new KeyedSerialQueue();
  /**
   * Work Wirebot runs for each chat in a session of its own (a scheduled
   * run): a stop of the chat ends it, also while its session is still opening
   * and there is nothing to cancel yet.
   */
  readonly #sideWork = new Map<string, Set<AbortController>>();
  /** A restart under way; new messages and scheduled runs wait for it. */
  #restart: Promise<void> | undefined;
  /** Shutting down: no scheduled run starts. */
  #stopping = false;

  public constructor(options: ConversationsOptions) {
    this.#agents = options.agents;
    this.#sessions = options.sessions;
    this.#store = options.store;
    this.#settings = options.settings;
    this.#transcriber = options.transcriber;
    this.#logger = options.logger;
  }

  /** Whether any agent is working, or a message or a scheduled run is on its way to one. */
  public get busy(): boolean {
    return this.#lanes.size > 0 || this.#sessions.all().some((session) => session.busy);
  }

  public defaultAgent(): string {
    const agent = this.#agents.starting(this.#settings().defaultAgent);
    if (agent === undefined) throw new BridgeError("Wirebot runs no providers.", "NO_AGENTS");
    return agent.id;
  }

  /** The chat's session; none when it has none, or its agent is no longer run. */
  public current(conversationKey: string): SessionRef | undefined {
    const ref = this.#store.active(conversationKey);
    return ref !== undefined && this.#agents.find(ref.agent) !== undefined ? ref : undefined;
  }

  /** The agent the chat talks to: its session's, or the one a new session starts on. */
  public agentOf(conversationKey: string): string {
    return this.current(conversationKey)?.agent ?? this.defaultAgent();
  }

  public async send(message: ChatMessage): Promise<void> {
    // Checked first, so that a message takes its lane at once when no restart is under way.
    if (this.#restart !== undefined) await this.#restart;
    const key = message.conversationKey;
    const request = { conversationKey: key, connector: message.connector };
    if (message.guest) {
      await this.sendAsGuest(message, request);
      return;
    }
    const waiting = new WaitingNote(message.invocation);
    const ref = this.current(key);
    if (this.#lanes.isBusy(key)) waiting.show(queuedNote);
    // A session that has to open first takes seconds: the reply shows meanwhile.
    else if (ref === undefined || !this.#sessions.has(ref)) waiting.show();
    const sent = await this.#lanes.run(key, async () => {
      try {
        // The chat's session opens while a voice message is transcribed.
        const [said] = await Promise.all([
          this.transcribed(message, waiting),
          this.chatSession(request),
        ]);
        return await this.sendWhenReady(request, message, said, waiting);
      } finally {
        waiting.end();
      }
    });
    await sent.taken;
  }

  /** Stop all of the chat's work: its own session's, a scheduled run's, a task's handed over in it. */
  public async stop(conversationKey: string): Promise<boolean> {
    const sideWork = [...(this.#sideWork.get(conversationKey) ?? [])];
    for (const work of sideWork) work.abort();
    const stopped = await Promise.all(
      this.working(conversationKey).map(async (session) => await session.cancel()),
    );
    return sideWork.length > 0 || stopped.includes(true);
  }

  /**
   * Stop the chat's work and start over in a new session, on the same agent
   * and model. Its place in the chat's lane is taken first, so that nothing
   * sent before it is left running, and messages sent after it go to the new
   * session.
   */
  public async reset(request: ChatRequest): Promise<void> {
    const key = request.conversationKey;
    const resetting = this.#lanes.run(key, async () => {
      await this.stop(key);
      const ref = this.current(key);
      if (ref === undefined) return;
      const setup = await this.setupOf(ref);
      const model = setup === undefined ? undefined : findOption(setup.configOptions, "model");
      const session = await this.#sessions.create(ref.agent, {
        ...request,
        options: { model: model?.currentValue },
      });
      await this.#store.switchTo(key, session.ref);
    });
    // Stopped first too: what holds the lane meanwhile, work a message waits for or a scheduled run.
    await Promise.all([resetting, this.stop(key)]);
  }

  /** Return the chat to its previous session; undefined when it had none. */
  public async back(request: ChatRequest): Promise<SessionRef | undefined> {
    const previous = this.#store.previous(request.conversationKey);
    if (previous === undefined) return undefined;
    await this.activate(request, previous);
    return previous;
  }

  /** Move the chat to a session it can continue, such as a scheduled run's. */
  public async activate(request: ChatRequest, ref: SessionRef): Promise<boolean> {
    return await this.holding(this.tryIdle(request.conversationKey), async () => {
      await this.reopened(request, ref);
      return await this.#store.switchTo(request.conversationKey, ref);
    });
  }

  /** The agent's commands (`/compact`, `/review`…) available in the chat's session. */
  public async commands(conversationKey: string): Promise<readonly AvailableCommand[]> {
    const ref = this.current(conversationKey);
    const setup = ref === undefined ? undefined : await this.setupOf(ref);
    return setup?.availableCommands ?? [];
  }

  /**
   * An agent's model option: the session's own when the chat is on that agent,
   * and otherwise what a new session there would start with.
   */
  public async modelChoice(conversationKey: string, agentId: string): Promise<ModelChoice> {
    const agent = this.#agents.get(agentId);
    const ref = this.current(conversationKey);
    const own = ref?.agent === agentId ? await this.setupOf(ref) : undefined;
    const option = findOption((own ?? (await agent.sessionSetup())).configOptions, "model");
    if (option === undefined) {
      return { agent: agentId, agentName: agent.name, option, value: undefined, model: undefined };
    }
    const chosen = this.#settings().agentOptions[agentId]?.[option.configId];
    const value =
      (own === undefined ? chosenValue(option, chosen) : undefined) ?? option.currentValue;
    return {
      agent: agentId,
      agentName: agent.name,
      option,
      value,
      model: valueName(option, value),
    };
  }

  /**
   * Use an agent and model. On the chat's own agent it changes the session's
   * model; on another agent the chat starts a session there, which can read
   * this one. Without a model the agent's default applies.
   */
  public async chooseModel(
    request: ChatRequest,
    agentId: string,
    model: string | undefined,
  ): Promise<ModelChange> {
    const key = request.conversationKey;
    const agentName = this.#agents.get(agentId).name;
    const ref = this.current(key);
    const own = ref?.agent === agentId;
    // The chat's own agent takes the model for its next turn, even while it
    // works; another agent's moves the chat, which waits for its work to end.
    return await this.holding(
      own ? this.#lanes.tryAcquire(key) : this.tryIdle(key),
      async (): Promise<ModelChange> => {
        const current = own ? await this.opened(request) : undefined;
        if (current !== undefined) {
          await this.#sessions.applyOptions(current, { model });
          return { kind: "changed", agentName };
        }
        const handoff = own || ref === undefined ? undefined : this.#agents.get(ref.agent).name;
        const session = await this.#sessions.create(agentId, {
          ...request,
          handoff,
          options: { model },
        });
        await this.#store.switchTo(key, session.ref);
        return { kind: "switched", agentName };
      },
    );
  }

  /**
   * Whether a scheduled run may start now. One that revisits a session of the
   * chat's (a heartbeat) waits until the chat has had nothing sent and nothing
   * running for a while, so as not to step on the user, and holds the chat's
   * lane while it runs. One in a session of its own (a cron run) holds
   * `ownLane` instead, and the chat goes on meanwhile. A restart waits for
   * either, as for any lane.
   */
  public tryAcquireBackground(conversationKey: string, ownLane?: string): BackgroundLease {
    const now = Date.now();
    if (this.#stopping || this.#restart !== undefined) {
      const retryAt = new Date(now + quietPeriodMs);
      return { acquired: false, reason: "The providers are restarting.", retryAt };
    }
    // A heartbeat continues one of the chat's sessions, so it takes the chat's lane once the
    // chat is quiet. A cron run's lane is its own, and the engine runs a schedule once at a time.
    const quietFor =
      ownLane === undefined ? this.#sessions.quietFor(conversationKey) : Number.POSITIVE_INFINITY;
    const lease =
      quietFor < quietPeriodMs ? undefined : this.#lanes.tryAcquire(ownLane ?? conversationKey);
    if (lease === undefined) {
      return {
        acquired: false,
        reason:
          quietFor === 0 ? "The conversation is busy." : "The conversation was used recently.",
        retryAt: new Date(now + quietPeriodMs - Math.min(quietFor, quietPeriodMs - 1_000)),
      };
    }
    const work = this.sideWork(conversationKey);
    return {
      acquired: true,
      signal: work.signal,
      release: () => {
        work.done();
        lease.release();
      },
    };
  }

  /** Run scheduled work, in the lane that `tryAcquireBackground` gave it. */
  public async runScheduled(turn: ScheduledTurn): Promise<void> {
    const request: OpenRequest = {
      conversationKey: turn.conversationKey,
      connector: turn.connector,
    };
    const options = { model: turn.model, thought_level: turn.effort };
    if (turn.session === undefined) {
      const agent = this.agentOf(turn.conversationKey);
      return await this.runIn(await this.#sessions.create(agent, { ...request, options }), turn);
    }
    const ref = turn.session;
    const session = await this.#sessions.resume(ref, request);
    if (turn.model === undefined && turn.effort === undefined) {
      return await this.runIn(session, turn);
    }
    // A heartbeat's model and effort are its run's: the session it revisits gets
    // its own back. Both, since a new model can take the effort with it.
    const own = currentValues(session, Object.keys(options));
    try {
      await this.#sessions.applyOptions(session, options);
      return await this.runIn(session, turn);
    } finally {
      // A turn that failed let the session go, so it is opened again to take them.
      await this.#sessions
        .resume(ref, request)
        .then(async (again) => await this.#sessions.applyOptions(again, own))
        .catch((error: unknown) => {
          this.#logger.warn("Could not give a session its options back after a scheduled run", {
            error,
          });
        });
    }
  }

  /** Stop every scheduled run, and keep new runs from starting, for shutdown. */
  public async interruptScheduled(): Promise<void> {
    this.#stopping = true;
    await Promise.all([...this.#sideWork.keys()].map(async (key) => await this.stop(key)));
  }

  /** Whether the agents are restarting or Wirebot is shutting down: new work waits or is refused. */
  public get restarting(): boolean {
    return this.#restart !== undefined || this.#stopping;
  }

  /**
   * Start work one session hands to another (a delegated task), in a session
   * of its own. In a chat opened for it the session becomes that chat's, for
   * the person to go on there; hidden, it is a session apart in the chat it
   * came from.
   * Resolves once the agent has taken the task in, with its reply.
   */
  public async handOver(work: HandOver): Promise<HandedOver> {
    // Asked from a session's work, which a restart waits for: waiting for the restart would hang both.
    if (this.restarting) {
      throw new BridgeError(
        "The agents are restarting. Hand the task over once they are back.",
        "RESTARTING",
      );
    }
    const key = work.chat.conversationKey;
    // A stop where the task came from, or where it runs, ends it while its session opens.
    const opening = [...new Set([work.from, key])].map((chat) => this.sideWork(chat));
    const start = async (): Promise<{ readonly session: LiveSession; readonly sent: Sent }> => {
      const session = await this.#sessions.create(work.agent, {
        ...work.chat,
        instructions: work.instructions,
        options: work.options,
      });
      try {
        const mode = findOption(session.configOptions, "mode")?.currentValue;
        if (work.mode !== undefined && mode !== work.mode) {
          throw new BridgeError(
            `${session.agent.name} did not take the mode ${work.mode}.`,
            "MODE_NOT_TAKEN",
          );
        }
        await this.#sessions.title(session, work.title);
        if (work.own) await this.#store.switchTo(key, session.ref);
        const blocks = await promptBlocks(work.task, []);
        // Checked with nothing awaited before the prompt: once sent, a stop cancels the session's work.
        if (opening.some((chat) => chat.signal.aborted)) {
          throw new BridgeError("The task was stopped before it began.", "INTERRUPTED");
        }
        return { session, sent: await session.prompt(blocks, work.task, work.invocation) };
      } catch (error) {
        await this.#sessions.discard(session);
        throw error;
      }
    };
    let started: { readonly session: LiveSession; readonly sent: Sent };
    try {
      // A chat of its own takes messages in its lane from now on; a session apart takes none.
      started = work.own ? await this.#lanes.run(key, start) : await start();
    } finally {
      for (const chat of opening) chat.done();
    }
    const { session, sent } = started;
    try {
      await sent.taken;
      // Always there: a new session is not busy, so the task opens a reply.
      if (sent.view === undefined) throw new BridgeError("The session was busy.", "SESSION_BUSY");
      return { session, reply: sent.view.result.promise };
    } catch (error) {
      // A chat of its own keeps its session, to go on in; a session apart is nobody's.
      if (!work.own) await this.#sessions.discard(session);
      throw error;
    }
  }

  /**
   * Send a session a message Wirebot writes, such as how a task it handed
   * over ended. A session that answered a person gets it while it is still
   * the chat's: into its work for that person, or once it is idle; false
   * when the chat has moved on, or a stop cancelled the message before the
   * session took it in, for the caller to tell the person instead. A
   * session that answered nobody (a scheduled run's) gets it once it is idle,
   * in a turn that holds its lane to the end, so that no person's message
   * joins work nobody watches.
   */
  public async tell(
    ref: SessionRef,
    chat: ChatRequest,
    text: string,
    invocation: Invocation,
  ): Promise<boolean> {
    if (this.#restart !== undefined) await this.#restart;
    const attended = invocation.responder !== undefined;
    for (;;) {
      const chats = this.isCurrent(chat.conversationKey, ref);
      if (attended && !chats) return false;
      // Taken at once: the chat stays busy from the task's end to its word arriving.
      const told = await this.#lanes.run(
        chats ? chat.conversationKey : sessionKey(ref),
        async () => {
          const blocks = await promptBlocks(text, []);
          for (;;) {
            const session = await this.#sessions.resume(ref, chat);
            // Checked again with nothing awaited before the prompt: the chat may have moved meanwhile.
            if (this.isCurrent(chat.conversationKey, ref) !== chats) return undefined;
            if (attended ? !joins(session, invocation) : session.busy) {
              await session.idle();
              continue;
            }
            const sent = await session.prompt(blocks, text, invocation);
            const taken = await sent.taken;
            if (!attended) await sent.view?.result.promise.catch(() => undefined);
            return taken;
          }
        },
      );
      if (told !== undefined) return told;
    }
  }

  /**
   * Restart every agent once the work under way ends. Messages that arrive
   * meanwhile wait and go to the restarted agents.
   */
  public async restartAgents(): Promise<void> {
    this.#restart ??= this.drainAndRestart().finally(() => {
      this.#restart = undefined;
    });
    await this.#restart;
  }

  private async drainAndRestart(): Promise<void> {
    // Messages on their way and work that starts while this waits are waited for too.
    while (this.busy) {
      await Promise.all([
        this.#lanes.settled(),
        ...this.#sessions.all().map(async (session) => await session.idle()),
      ]);
    }
    await Promise.all(this.#agents.list().map(async (agent) => await agent.restart()));
  }

  private async runIn(session: LiveSession, turn: ScheduledTurn): Promise<void> {
    await this.#sessions.title(session, turn.title);
    await turn.started(session.ref);
    const blocks = await promptBlocks(turn.prompt, []);
    const stopped = new BridgeError("The scheduled run was stopped.", "INTERRUPTED");
    if (turn.signal.aborted) {
      // Nothing was said: a cron run's new session is not kept.
      if (turn.session === undefined) await this.#sessions.discard(session);
      throw stopped;
    }
    // The run says what it has to with `send_message`; its reply is read by nobody.
    const reply = await this.promptAlone(session, blocks, turn.prompt, turn.invocation);
    if (reply.stopReason === "cancelled") throw stopped;
    // Cut short, it may not have said what it had to: it fails, which its chat is told.
    if (reply.stopReason !== "end_turn") {
      throw new Error(`The provider stopped before the run finished (${reply.stopReason}).`);
    }
  }

  /** The chat's sessions that are working: its own, a scheduled run's, a task's handed over in it. */
  private working(conversationKey: string): readonly LiveSession[] {
    return this.#sessions
      .all()
      .filter((session) => session.busy && session.origin.conversationKey === conversationKey);
  }

  /** Whether the session is the chat's. */
  private isCurrent(conversationKey: string, ref: SessionRef): boolean {
    const current = this.current(conversationKey);
    return current !== undefined && sessionKey(current) === sessionKey(ref);
  }

  /** Track work the chat's stop must end, until `done`. */
  private sideWork(conversationKey: string): { readonly signal: AbortSignal; done(): void } {
    const controller = new AbortController();
    const work = this.#sideWork.get(conversationKey) ?? new Set<AbortController>();
    work.add(controller);
    this.#sideWork.set(conversationKey, work);
    return {
      signal: controller.signal,
      done: () => {
        work.delete(controller);
        if (work.size === 0 && this.#sideWork.get(conversationKey) === work) {
          this.#sideWork.delete(conversationKey);
        }
      },
    };
  }

  /** The chat's lane, when nothing is under way there: no work, and no message on its way. */
  private tryIdle(conversationKey: string): Lease | undefined {
    return this.working(conversationKey).length > 0
      ? undefined
      : this.#lanes.tryAcquire(conversationKey);
  }

  /** Change the chat while holding its lane; refused when the lane could not be had. */
  private async holding<T>(lease: Lease | undefined, change: () => Promise<T>): Promise<T> {
    if (lease === undefined) {
      throw new BridgeError(
        "The conversation is busy. Stop or wait for the current turn first.",
        "CONVERSATION_BUSY",
      );
    }
    try {
      return await change();
    } finally {
      lease.release();
    }
  }

  /** A guest's message, in a session of its own that ends with its reply, however that goes. */
  private async sendAsGuest(message: ChatMessage, request: ChatRequest): Promise<void> {
    const sent = await this.#lanes.run(message.conversationKey, async () => {
      const [session, said] = await Promise.all([
        this.#sessions.create(this.defaultAgent(), { ...request, guest: true }),
        this.transcribed(message),
      ]);
      try {
        const prompt = await this.promptFor(session, message, said);
        return await session.prompt(prompt.blocks, prompt.text, message.invocation);
      } finally {
        void session.idle().then(async () => await this.#sessions.discard(session));
      }
    });
    await sent.taken;
  }

  /**
   * Send once the chat's session may take the message from this person: idle,
   * or working for them. It is checked with nothing awaited between it and the
   * sending, since the agent may start work of its own at any time.
   */
  private async sendWhenReady(
    request: ChatRequest,
    message: ChatMessage,
    said: Said,
    waiting: WaitingNote,
  ): Promise<Sent> {
    for (;;) {
      const session = await this.chatSession(request);
      const prompt = await this.promptFor(session, message, said);
      if (joins(session, message.invocation)) {
        return await session.prompt(prompt.blocks, prompt.text, message.invocation);
      }
      // Someone else's work: its approvals and reply are theirs. The session is
      // looked up again after it, since the chat or the agent may have left it.
      waiting.show(queuedNote);
      await session.idle();
    }
  }

  /**
   * A chat message as the session takes it: images inline to an agent that
   * takes them, and as files otherwise. A new session is titled after it.
   */
  private async promptFor(
    session: LiveSession,
    message: ChatMessage,
    said: Said,
  ): Promise<{ readonly blocks: readonly ContentBlock[]; readonly text: string }> {
    const seesImages = (await session.agent.capabilities()).prompt?.image != null;
    const images = said.attachments.filter((attachment) => seesImages && isInlineImage(attachment));
    const text = messageText(
      said.text,
      message.connector,
      said.attachments.filter((attachment) => !images.includes(attachment)),
    );
    const blocks = await promptBlocks(text, images, message.context);
    await this.#sessions.title(session, text);
    return { blocks, text };
  }

  private async transcribed(message: ChatMessage, waiting?: WaitingNote): Promise<Said> {
    const voice = message.attachments.some((attachment) => attachment.kind === "voice");
    if (voice && this.#transcriber !== undefined) waiting?.show(transcribingNote);
    return await withTranscripts(
      message.text,
      message.syntheticText,
      message.attachments,
      this.#transcriber,
      this.#logger,
    );
  }

  /**
   * Send a message Wirebot writes itself and wait for its reply. It is refused
   * while the agent works, as on work it started by itself, which would take
   * the message in and answer someone else.
   */
  private async promptAlone(
    session: LiveSession,
    blocks: readonly ContentBlock[],
    text: string,
    invocation: Invocation,
  ): Promise<FinishedReply> {
    const busy = new BridgeError("The session was busy.", "SESSION_BUSY");
    if (session.busy) throw busy;
    const sent = await session.prompt(blocks, text, invocation);
    await sent.taken;
    // Always there: a session that is not busy opens a reply for the message.
    if (sent.view === undefined) throw busy;
    return await sent.view.result.promise;
  }

  /**
   * A session's options and commands as they are, or as resuming it would give
   * them, without resuming it; undefined when its agent no longer has it.
   */
  private async setupOf(ref: SessionRef): Promise<SessionSetup | undefined> {
    const live = await this.#sessions.find(ref);
    if (live !== undefined) return live;
    try {
      return await this.#agents.get(ref.agent).sessionSetup(ref.sessionId);
    } catch (error) {
      if (!isSessionNotFound(error)) throw error;
      return undefined;
    }
  }

  private async chatSession(request: ChatRequest): Promise<LiveSession> {
    const ref = this.current(request.conversationKey);
    const session = await this.opened(request);
    if (session !== undefined) return session;
    const created = await this.#sessions.create(ref?.agent ?? this.defaultAgent(), request);
    await this.#store.switchTo(request.conversationKey, created.ref);
    return created;
  }

  /** A session the chat moves to, open: one its agent no longer has is refused. */
  private async reopened(request: ChatRequest, ref: SessionRef): Promise<void> {
    await this.#sessions.resume(ref, request).catch((error: unknown) => {
      if (!isSessionNotFound(error)) throw error;
      throw new BridgeError(
        `${this.#agents.get(ref.agent).name} no longer has that session.`,
        "SESSION_NOT_FOUND",
        { cause: error },
      );
    });
  }

  /** The chat's session, open; undefined when it has none, or its agent no longer has it. */
  private async opened(request: ChatRequest): Promise<LiveSession | undefined> {
    const ref = this.current(request.conversationKey);
    if (ref === undefined) return undefined;
    try {
      return await this.#sessions.resume(ref, request);
    } catch (error) {
      if (!isSessionNotFound(error)) throw error;
      this.#logger.info("The agent no longer has the chat's session", {
        conversation: request.conversationKey,
      });
      return undefined;
    }
  }
}

/** The session's values of the options named, to give them back after a change. */
function currentValues(
  session: LiveSession,
  names: readonly string[],
): Record<string, OptionValue> {
  const current: Record<string, OptionValue> = {};
  for (const name of names) {
    const option = findOption(session.configOptions, name);
    if (option !== undefined) current[name] = option.currentValue;
  }
  return current;
}

/** Whether a message may go to the session's work now: it is idle, or working for the same person. */
function joins(session: LiveSession, invocation: Invocation): boolean {
  if (!session.busy) return true;
  const working = session.invocation.owner;
  return (
    working !== undefined &&
    invocation.owner !== undefined &&
    sameReference(working, invocation.owner)
  );
}
