/**
 * Chats and the agent sessions behind them: which session a chat is in,
 * sending its messages in order with what the session has not seen of the
 * chat, switching agents and models, and running scheduled work without
 * stepping on the user. A person's chat and a task's are the same here.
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
import {
  type Arrival,
  type InboundAttachment,
  type ProviderReference,
  sameReference,
} from "../core/channel.js";
import { isCommandName } from "../core/commands.js";
import type { ConversationStore } from "../core/conversation-store.js";
import type { WirebotSettings } from "../core/settings-store.js";
import { KeyedSerialQueue, sleep, withTimeout } from "../shared/async.js";
import { BridgeError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import type { Atomic } from "../storage/database.js";
import type { VoiceTranscriber } from "../transcription/service.js";
import { changedInstructions } from "./context.js";
import { handedHistory } from "./history.js";
import type { Invocation } from "./invocation.js";
import { isInlineImage, messageText, promptBlocks, type Said, withTranscripts } from "./prompt.js";
import type { FinishedReply } from "./reply.js";
import {
  type Briefed,
  type LiveSession,
  type Sent,
  type SessionRef,
  sessionKey,
} from "./session.js";
import { modelOf, type OpenRequest, type Sessions } from "./sessions.js";
import type { Incoming, Transcripts, Unseen } from "./transcript.js";
import { type NewTurn, type Turns, turnOf, type WaitingTurn } from "./turns.js";
import {
  answerNote,
  queuedNote,
  restartingNote,
  transcribingNote,
  WaitingNote,
} from "./waiting.js";
import type { WorkSoFar } from "./work-log.js";

type Lease = Readonly<{ release: () => void }>;

/** Work Wirebot starts for a chat, or a message on its way there: a stop ends it before it reaches the agent. */
interface SideWork extends Arrival {
  abort(reason?: BridgeError): void;
  /**
   * `arriving`, while a connector reads the message; `queued`, while it waits
   * for someone else's work to end, which a stop of that work lets it do.
   */
  state: "arriving" | "going" | "queued";
}

export interface ChatMessage {
  readonly conversationKey: string;
  readonly connector: string;
  /** Who wrote the message. */
  readonly sender: string;
  readonly text: string;
  /** It is a command of the agent's own, which goes alone: agents read one only as a prompt's one block. */
  readonly isCommand: boolean;
  readonly syntheticText: boolean;
  readonly attachments: readonly InboundAttachment[];
  readonly invocation: Invocation;
  /** The message's own since it came, when that was a while ago. */
  readonly arrival?: Arrival | undefined;
  /** A guest's message gets a session of its own, discarded after the reply. */
  readonly guest: boolean;
  readonly context?: Readonly<Record<string, string>> | undefined;
}

/** The chat a session is opened for. */
export type ChatRequest = Pick<OpenRequest, "conversationKey" | "connector" | "unattended">;

/** What is on record of words from when they are on their way. */
export interface OnRecord {
  /**
   * Writes something with them, once a restart would bring them again. False
   * when they are not to be sent: what they are of was stopped while they waited.
   */
  readonly kept?: (() => boolean) | undefined;
  /** The waiting turn that they are of: they go only to the agent it is with, unless it was stopped. */
  readonly goesOn?: WaitingTurn | undefined;
}

/** A message as it goes to a session: its words, and what the session has not been told. */
interface Prompt extends OnRecord {
  readonly blocks: readonly ContentBlock[];
  readonly said: Incoming;
  readonly briefed: Briefed | undefined;
}

export interface ScheduledTurn {
  readonly conversationKey: string;
  readonly connector: string;
  readonly prompt: string;
  /** A new session's title. */
  readonly title: string;
  /** The session a heartbeat continues, or a run that a restart cut short; a cron run starts a new one. */
  readonly session: SessionRef | undefined;
  readonly invocation: Invocation;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  /** The turn of a run that a restart cut short. */
  readonly goesOn: WaitingTurn | undefined;
  /** The lease's signal: a stop of the chat ends the run. */
  readonly signal: AbortSignal;
  /** Keeps the run's session, with what is sent to it: it can be continued however it ends. */
  started(session: SessionRef): void;
}

/** How a scheduled run's turn finished, and who wrote it, as its chat's record keeps it. */
export interface RunAnswer {
  readonly reply: FinishedReply;
  readonly agent: string;
  readonly sessionId: string;
  readonly model?: string | undefined;
}

/** What the chat's session does now. */
export interface WorkUnderWay extends WorkSoFar {
  readonly waitsForPerson: boolean;
}

/** What became of words told to a scheduled run: whether its session took them, and how the turn they began ended. */
export interface RunTold {
  readonly taken: boolean;
  readonly answer?: RunAnswer | undefined;
}

/** A scheduled run that a stop of its chat, or the shutdown, ended before it was done. */
export function runStopped(): BridgeError {
  return new BridgeError("The scheduled run was stopped.", runStoppedCode);
}

const runStoppedCode = "RUN_STOPPED";

/** Whether a run's error is that it was stopped, not that it failed. */
export function wasStopped(error: unknown): boolean {
  return error instanceof BridgeError && error.code === runStoppedCode;
}

/** The chat cannot be changed while something of it works. */
export function chatBusy(): BridgeError {
  return new BridgeError(
    "Something still runs in this chat. Wait until it ends, or stop it, and try again.",
    "CONVERSATION_BUSY",
  );
}

/** Why the shutdown ends what is on its way. */
const shutdown = new BridgeError("Wirebot is stopping.", "STOPPED");
/** The signals of work that a person stopped, some of it after the shutdown had ended it. */
const stopped = new WeakSet<AbortSignal>();

/** Whether the shutdown alone ended the work with this signal, which then goes on after it. */
export function endedByShutdown(signal: AbortSignal): boolean {
  return signal.reason === shutdown && !stopped.has(signal);
}

/** What a turn for the owner is known by among those under way. */
function turnKey(
  owner: ProviderReference,
  chat: string,
  agent: string,
  { turn, run }: Invocation,
): string {
  return turn ?? run?.id ?? turnOf(owner, chat, agent);
}

/** The turn that work in a chat is; undefined for a guest's, which is for nobody Wirebot could write to later. */
function turnIn(
  { conversationKey: chat, connector }: ChatRequest,
  ref: SessionRef,
  invocation: Invocation,
): NewTurn | undefined {
  const { owner, deliveryTarget: target, run } = invocation;
  if (owner === undefined || target === undefined) return undefined;
  const { agent } = ref;
  const key = turnKey(owner, chat, agent, invocation);
  const own = run === undefined ? {} : { run: { ...run, ...ref } };
  return { key, agent, chat, connector, owner, target, ...own };
}

/** Taken as the turn ends: a heartbeat's session gets its own model back after. */
function answerOf(session: LiveSession, reply: FinishedReply): RunAnswer {
  return {
    reply,
    agent: session.agent.id,
    sessionId: session.ref.sessionId,
    ...modelOf(session.configOptions),
  };
}

/** A chat that starts with a message of its own, not with a person's: a task's. */
export interface NewChat {
  readonly chat: ChatRequest;
  readonly agent: string;
  /** What its session must take, in this order: refused when it does not. */
  readonly options: Readonly<Record<string, OptionValue>>;
  readonly title: string;
  readonly said: Incoming;
  readonly context: Readonly<Record<string, string>>;
  readonly invocation: Invocation;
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
  readonly storage: Atomic;
  readonly agents: Agents;
  readonly sessions: Sessions;
  readonly store: ConversationStore;
  readonly transcripts: Transcripts;
  /** What is under way, for the next start to go on with. */
  readonly turns: Turns;
  readonly settings: () => WirebotSettings;
  readonly transcriber?: VoiceTranscriber | undefined;
  readonly logger: Logger;
}

/** A scheduled run waits this long after the user last wrote in its chat. */
const quietPeriodMs = 30_000;
/** How long a chat that starts over waits for the word of the work it stopped, to leave it behind too. */
const stoppingMs = 10_000;
/** How often a restart looks whether the work it waits for has ended, or waits for a person. */
const drainingMs = 250;

export class Conversations {
  readonly #storage: Atomic;
  readonly #agents: Agents;
  readonly #sessions: Sessions;
  readonly #store: ConversationStore;
  readonly #transcripts: Transcripts;
  readonly #turns: Turns;
  readonly #settings: () => WirebotSettings;
  readonly #transcriber: VoiceTranscriber | undefined;
  readonly #logger: Logger;
  /**
   * Each chat's lane: a message holds it until it is on its way to the agent,
   * so messages arrive in order, and a scheduled run holds it while it runs.
   * The agent itself holds or folds in messages that arrive while it works.
   */
  readonly #lanes = new KeyedSerialQueue();
  /** What is on its way to each chat's agents, in the order it came, which a stop ends while there is nothing to cancel yet. */
  readonly #sideWork = new Map<string, Set<SideWork>>();
  /** Chats whose new session is being opened. */
  readonly #startingOver = new Set<string>();
  /** A restart under way; new messages and scheduled runs wait for it. */
  #restart: Promise<void> | undefined;
  /** Shutting down: no scheduled run starts. */
  #stopping = false;

  public constructor(options: ConversationsOptions) {
    this.#storage = options.storage;
    this.#agents = options.agents;
    this.#sessions = options.sessions;
    this.#store = options.store;
    this.#transcripts = options.transcripts;
    this.#turns = options.turns;
    this.#settings = options.settings;
    this.#transcriber = options.transcriber;
    this.#logger = options.logger;
    options.sessions.whileKept((session, reply, invocation) => {
      // A run's turn ends once its answer is posted, which is for whoever posts it to say.
      const isChats = this.isCurrent(session.origin.conversationKey, session.ref);
      if (session.busy || !isChats || invocation.run !== undefined) return;
      // Cut short by the shutdown, be it after this reply, it goes on after.
      const isWhole = reply.ended === undefined && !session.cutShort;
      if (!this.#stopping || isWhole) this.over(session, invocation);
    });
  }

  /** Whether any agent is working, or a message or a scheduled run is on its way to one. */
  public get busy(): boolean {
    return this.#lanes.size > 0 || this.#sessions.all().some((session) => session.busy);
  }

  /** The same without work that waits for a person, which would keep an update away for as long as they are. */
  public get wouldInterrupt(): boolean {
    return (
      this.#lanes.size > 0 ||
      this.#sessions.all().some((session) => session.busy && !session.waitsForPerson)
    );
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

  /** The provider the chat talks to: its session's, or the one a new session starts on. */
  public agentOf(conversationKey: string): string {
    return this.#agents.providerOf(this.current(conversationKey)?.agent ?? this.defaultAgent());
  }

  /** Whether the chat's session is read-only. */
  public isReadOnly(conversationKey: string): boolean {
    return this.#agents.isReadOnly(this.current(conversationKey)?.agent ?? "");
  }

  public async send(message: ChatMessage): Promise<void> {
    const key = message.conversationKey;
    const request = { conversationKey: key, connector: message.connector };
    if (message.guest) {
      if (this.#restart !== undefined) await this.#restart;
      await this.sendAsGuest(message, request);
      return;
    }
    const waiting = new WaitingNote(message.invocation);
    const ref = this.current(key);
    const startsOver = this.#startingOver.has(key);
    if (this.#restart !== undefined) waiting.show(restartingNote);
    else if (this.#lanes.isBusy(key) && !startsOver) waiting.show(queuedNote);
    // A session that has to open first takes seconds: the reply shows meanwhile.
    else if (startsOver || ref === undefined || !this.#sessions.has(ref)) waiting.show();
    const work = this.going(key, message.arrival);
    // Voice is turned into words while the chat's session opens.
    const transcribing = this.transcribed(message, waiting);
    transcribing.catch(() => undefined);
    let isTold = false;
    // Someone else's question stays open for as long as they like, which a line in the chat has to say.
    const waitsBehind = (session: LiveSession): void => {
      if (!session.waitsForPerson) waiting.show(queuedNote);
      else if (!isTold) {
        isTold = true;
        waiting.end();
        void message.invocation.responder?.sendText(answerNote).catch(() => undefined);
      }
    };
    try {
      const sent = await this.deliver(
        request,
        waiting.invocation,
        work,
        async (session) => await this.promptFor(session, message, await transcribing),
        waitsBehind,
      );
      waiting.end();
      await sent.taken;
    } catch (error) {
      // Told to wait by a line in the chat, it has no note to end.
      if (isTold && work.signal.aborted) waiting.show();
      waiting.end(work.signal.aborted ? "Stopped." : "");
      if (!work.signal.aborted) throw error;
    } finally {
      work.done();
    }
  }

  /** What a message says, its voice as words and its files by their paths. */
  public async words(message: ChatMessage): Promise<string> {
    const said = await this.transcribed(message);
    return messageText(said.text, message.connector, said.attachments);
  }

  /** Keep a word of Wirebot's own on the chat, for its agent to get with the next message. */
  public note(conversationKey: string, text: string): void {
    this.#transcripts.append(conversationKey, {
      at: new Date().toISOString(),
      role: "wirebot",
      text,
    });
  }

  /**
   * Stop all of the chat's work: its own session's, a scheduled run's, and
   * what is on its way to them and came before the command `by`. What waits
   * for that work stays: it is next.
   *
   * The sessions close too, to be resumed when used, since only that ends all
   * they run: an agent told to cancel goes on with what it counts as
   * background work, as Codex does any command it has begun to poll.
   */
  public async stop(conversationKey: string, by?: Arrival): Promise<boolean> {
    const onItsWay = this.abort(conversationKey, by, ({ state }) => state !== "queued");
    const stopping = this.cancel(conversationKey);
    // Its place in the lane is taken at once: whatever comes next finds them closed.
    void this.#lanes.run(conversationKey, async () => await this.closeStopped(conversationKey));
    return (await stopping) || onItsWay;
  }

  /** Stop all of the chat's work, and what waits for it too: nobody goes on in the chat. */
  public async end(conversationKey: string): Promise<boolean> {
    const waiting = this.abort(conversationKey);
    return (await this.stop(conversationKey)) || waiting;
  }

  /** Let go of a chat that never began. */
  private forget(conversationKey: string): void {
    this.#storage.transaction(() => {
      this.#store.forget(conversationKey);
      this.#turns.endIn(conversationKey);
    });
  }

  /** Whether the chat's session is working. A scheduled run of the chat's may be beside it, in its own. */
  public worksIn(conversationKey: string): boolean {
    return this.#sessions
      .of(conversationKey)
      .some(({ busy, ref }) => busy && this.isCurrent(conversationKey, ref));
  }

  /** How far the work of the chat's session is; undefined when it is at none. */
  public workUnderWay(conversationKey: string): WorkUnderWay | undefined {
    const session = this.#sessions
      .of(conversationKey)
      .find(({ ref }) => this.isCurrent(conversationKey, ref));
    const soFar = session?.soFar;
    if (session === undefined || soFar === undefined) return undefined;
    return { ...soFar, waitsForPerson: session.waitsForPerson };
  }

  /** Once what the chat's agents do now has ended. */
  public async idle(conversationKey: string): Promise<void> {
    await Promise.all(
      this.#sessions.of(conversationKey).map(async (session) => await session.idle()),
    );
  }

  /**
   * Stop the chat's work, the background included, and start over in a new
   * session, on the same agent and model, which is told nothing of what was
   * said before. Its place in the chat's lane is taken first, so that nothing
   * sent before the command `by` is left running, and messages sent after it
   * go to the new session.
   */
  public async reset(request: ChatRequest, by?: Arrival): Promise<void> {
    const key = request.conversationKey;
    this.#startingOver.add(key);
    const resetting = this.#lanes.run(key, async () => {
      await this.cancel(key);
      const ref = this.current(key);
      const [session, begins] = await Promise.all([
        ref === undefined ? undefined : this.startedOver(request, ref),
        // What is said in the chat while the session opens is the new one's.
        this.closeStopped(key).then(() => this.#transcripts.length(key)),
      ]);
      this.#store.restart(key, session?.ref, begins);
    });
    this.abort(key, by);
    // Stopped first too: what holds the lane meanwhile, such as a scheduled run.
    await Promise.all([resetting, this.cancel(key)]).finally(() => this.#startingOver.delete(key));
  }

  /** Move the chat to a session it can continue, such as a scheduled run's. */
  public async activate(request: ChatRequest, ref: SessionRef): Promise<boolean> {
    return await this.holding(this.tryIdle(request.conversationKey), async () => {
      await this.reopened(request, ref);
      return await this.moveTo(request.conversationKey, ref);
    });
  }

  /** The options and commands of the chat's session; undefined when it has none. */
  public async setup(conversationKey: string): Promise<SessionSetup | undefined> {
    const ref = this.current(conversationKey);
    return ref === undefined ? undefined : await this.setupOf(ref);
  }

  /** The agent's commands (`/compact`, `/review`…) that can be typed in the chat, from its session. */
  public async commands(conversationKey: string): Promise<readonly AvailableCommand[]> {
    const listed = (await this.setup(conversationKey))?.availableCommands ?? [];
    return listed.filter(({ name }) => isCommandName(name));
  }

  /**
   * A provider's model option: that of the chat's session with it, when it
   * has one, and otherwise what a new session there would start with.
   */
  public async modelChoice(conversationKey: string, agentId: string): Promise<ModelChoice> {
    const agent = this.#agents.get(agentId);
    const ref = this.#store.session(conversationKey, this.agentHere(conversationKey, agentId));
    const own = ref === undefined ? undefined : await this.setupOf(ref);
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
   * Use a provider and model. On the chat's own provider it changes the
   * session's model; on another the chat goes on in its session there, or a
   * new one, read-only when the chat is. Without a model that session keeps
   * its own, or the provider's default applies.
   */
  public async chooseModel(
    request: ChatRequest,
    providerId: string,
    model: string | undefined,
  ): Promise<ModelChange> {
    const key = request.conversationKey;
    const agentId = this.agentHere(key, providerId);
    const agentName = this.#agents.get(agentId).name;
    const own = this.current(key)?.agent === agentId;
    // The chat's own agent takes the model for its next turn, even while it
    // works; another agent's moves the chat, which waits for its work to end.
    return await this.holding(
      own ? this.#lanes.tryAcquire(key) : this.tryIdle(key),
      async (): Promise<ModelChange> => {
        const known = this.#store.session(key, agentId);
        const kept = known === undefined ? undefined : await this.opened(request, known);
        const session =
          kept ??
          (await this.#sessions.create(agentId, {
            ...request,
            options: { model },
            ...(known === undefined ? {} : { like: known }),
          }));
        if (kept !== undefined) await this.#sessions.applyOptions(kept, { model });
        await this.moveTo(key, session.ref);
        return { kind: own ? "changed" : "switched", agentName };
      },
    );
  }

  /**
   * Go on read-only, or no longer: in the chat's other session with its
   * provider, or a new one, on the same options. Refused while anything of the
   * chat's works or runs in the background, which would go on as it began.
   */
  public async setReadOnly(request: ChatRequest, readOnly: boolean): Promise<void> {
    const key = request.conversationKey;
    const left = this.current(key);
    const agentId = this.#agents.variant(left?.agent ?? this.defaultAgent(), readOnly);
    if (agentId === left?.agent) return;
    const works = this.#sessions.of(key).some((session) => session.busy || session.runsOn);
    await this.holding(works ? undefined : this.tryIdle(key), async () => {
      const known = this.#store.session(key, agentId);
      const kept = known === undefined ? undefined : await this.opened(request, known);
      const like = left === undefined ? {} : { like: left };
      const session = kept ?? (await this.#sessions.create(agentId, { ...request, ...like }));
      if (kept !== undefined && left !== undefined) await this.#sessions.takeOptions(kept, left);
      await this.moveTo(key, session.ref);
    });
  }

  /** The agent of a provider's that the chat talks to, or would: the read-only one when the chat is. */
  private agentHere(conversationKey: string, providerId: string): string {
    return this.#agents.variant(providerId, this.isReadOnly(conversationKey));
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

  /** Work a scheduled run; resolves with how it finished, for its answer to be posted. */
  public async runScheduled(turn: ScheduledTurn): Promise<RunAnswer> {
    const request: OpenRequest = {
      conversationKey: turn.conversationKey,
      connector: turn.connector,
      ...(turn.invocation.run?.apart === true ? { unattended: true } : {}),
    };
    const options = { model: turn.model, thought_level: turn.effort };
    if (turn.session === undefined) {
      const agent = this.current(turn.conversationKey)?.agent ?? this.defaultAgent();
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
    session.lent = true;
    try {
      await this.#sessions.applyOptions(session, options);
      return await this.runIn(session, turn);
    } finally {
      session.lent = false;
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

  /**
   * Stop every scheduled run and what is on its way to an agent, and keep new
   * runs from starting, for shutdown. A message still being read stays: once
   * it is, its person is told that Wirebot stops.
   */
  public async interruptScheduled(): Promise<void> {
    this.#stopping = true;
    await Promise.all(
      [...this.#sideWork.keys()].map(async (key) => {
        this.abort(key, undefined, ({ state }) => state === "going", shutdown);
        await this.cancelSessions(key);
      }),
    );
  }

  /**
   * Start a chat with a message of its own, in a session with the options it
   * names. Resolves once the agent has taken the message in; the chat goes on
   * from there as any other does. One that could not begin is forgotten.
   */
  public async begin(work: NewChat): Promise<LiveSession> {
    this.refuseWhileRestarting();
    const key = work.chat.conversationKey;
    const opening = this.sideWork(key);
    let session: LiveSession | undefined;
    const start = async (): Promise<Sent> => {
      session = await this.#sessions.create(work.agent, { ...work.chat, options: work.options });
      refuseUntaken(session, work.options);
      await this.#sessions.title(session, work.title);
      this.#store.switchTo(key, session.ref);
      const blocks = await promptBlocks(work.said.text, [], work.context);
      // Checked with nothing awaited before the prompt: once sent, a stop cancels the session's work.
      if (opening.signal.aborted) {
        throw new BridgeError("The task was stopped before it began.", "INTERRUPTED");
      }
      return await this.dispatch(
        session,
        { blocks, said: work.said, briefed: undefined },
        work.invocation,
      );
    };
    try {
      const sent = await this.#lanes.run(key, start);
      if (session === undefined || !(await sent.taken)) {
        throw new BridgeError("The task was stopped before it began.", "INTERRUPTED");
      }
      return session;
    } catch (error) {
      if (session !== undefined) {
        this.forget(key);
        await this.#sessions.discard(session);
      }
      throw error;
    } finally {
      opening.done();
    }
  }

  /** Put such words on record ahead of `tell`, which sends them as the turn this answers. */
  public waiting(request: ChatRequest, said: Incoming, by: Invocation): WaitingTurn | undefined {
    const ref = this.requireSession(request.conversationKey);
    const turn = turnIn(request, ref, by);
    return turn && this.#turns.wait(turn, said.text);
  }

  /**
   * Send the chat's agent words that no person wrote there, such as how a task
   * it handed over ended: into its work for the same person, or as a turn of
   * its own. False when a stop came before the agent took them in, or `kept`
   * says so.
   */
  public async tell(
    request: ChatRequest,
    said: Incoming,
    invocation: Invocation,
    onRecord: OnRecord = {},
  ): Promise<boolean> {
    const key = request.conversationKey;
    const work = this.sideWork(key);
    try {
      const agent = onRecord.goesOn?.agent;
      this.requireSession(key, agent);
      const compose = async (session: LiveSession): Promise<Prompt> => {
        // The chat may have moved to another agent while the words waited.
        this.requireSession(key, agent);
        return { ...(await this.promptOf(session, said)), ...onRecord };
      };
      return await (await this.deliver(request, invocation, work, compose)).taken;
    } catch (error) {
      if (work.signal.aborted) return false;
      throw error;
    } finally {
      work.done();
    }
  }

  /**
   * The same for a session that may not be the chat's: a scheduled run's. It
   * gets the words once it is idle, in a turn that holds its lane to the end,
   * so that nothing joins work nobody watches, and whose end is the run's to
   * post. `signal` is that of the caller's `sideWork`, kept until it has
   * posted the end, so that a stop of the chat ends both.
   */
  public async tellRun(
    ref: SessionRef,
    request: ChatRequest,
    said: Incoming,
    invocation: Invocation,
    signal: AbortSignal,
    onRecord: OnRecord,
  ): Promise<RunTold> {
    const key = request.conversationKey;
    for (;;) {
      if (this.#restart !== undefined) await this.#restart;
      // A heartbeat holds its chat's lane, whichever session the chat is in by now.
      const isChats = invocation.run?.apart === false || this.isCurrent(key, ref);
      const lane = isChats ? key : sessionKey(ref);
      const { told, behind } = await this.#lanes.run(lane, async () => {
        const session = await this.#sessions.resume(ref, request);
        const prompt = await this.promptOf(session, said);
        if (signal.aborted) return { told: { taken: false } };
        if (session.busy) return { behind: session };
        const sent = await this.dispatch(session, { ...prompt, ...onRecord }, invocation);
        const taken = await sent.taken;
        const reply = await sent.view?.result;
        return { told: { taken, answer: reply && answerOf(session, reply) } };
      });
      if (behind === undefined) return told;
      // Outside the lane, where the person's messages still reach the work.
      await behind.idle();
    }
  }

  /** Refuse what a session's work asks for while a restart waits for that work: waiting for it would hang both. */
  private refuseWhileRestarting(): void {
    if (this.#restart === undefined && !this.#stopping) return;
    throw new BridgeError(
      "The agents are restarting. Hand the task over once they are back.",
      "RESTARTING",
    );
  }

  /**
   * Restart every agent once the work under way ends. Messages that arrive
   * meanwhile wait and go to the restarted agents. Work that waits for a
   * person is stopped: it could hold everyone up for as long as they are away.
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
      const waiting = this.#sessions.all().filter((session) => session.waitsForPerson);
      await Promise.all(waiting.map(async (session) => await session.cancel()));
      await sleep(drainingMs);
    }
    await this.#agents.restart();
  }

  private async runIn(session: LiveSession, turn: ScheduledTurn): Promise<RunAnswer> {
    await this.#sessions.title(session, turn.title);
    const prompt = await this.promptOf(session, { role: "wirebot", text: turn.prompt });
    // On record before the agent hears of it: whatever it may have done, no restart begins it anew.
    const kept = (): boolean => {
      turn.started(session.ref);
      return true;
    };
    const { goesOn, invocation } = turn;
    if (turn.signal.aborted || !this.underWay(session, { ...prompt, kept, goesOn }, invocation)) {
      // Nothing was said: a cron run's new session is not kept.
      if (turn.session === undefined) await this.#sessions.discard(session);
      throw runStopped();
    }
    // Nobody watches it work: its last message is posted once it is done, or why it is not.
    return answerOf(session, await this.promptAlone(session, prompt, invocation));
  }

  /** Stop what the chat's sessions do, for someone: from now on none of it goes on after a restart. */
  private async cancel(conversationKey: string): Promise<boolean> {
    const stopped = await Promise.all([
      // The agents hear of it first, whatever becomes of the record.
      this.cancelSessions(conversationKey),
      (async () => this.#turns.endIn(conversationKey))(),
    ]);
    return stopped.includes(true);
  }

  /** Stop what the chat's sessions do, and withdraw what they ask; false when there was nothing. */
  private async cancelSessions(conversationKey: string): Promise<boolean> {
    const sessions = this.#sessions.of(conversationKey);
    const stopped = await Promise.all(sessions.map(async (session) => await session.cancel()));
    return stopped.includes(true);
  }

  /**
   * What no person writes in a chat goes only to the session there, and what
   * a restart cut short only to the agent it was with: a new session, or
   * another agent, may be allowed more.
   */
  public requireSession(conversationKey: string, agent?: string): SessionRef {
    const current = this.current(conversationKey);
    if (current !== undefined && (agent === undefined || agent === current.agent)) return current;
    throw new BridgeError(
      "There is no session to go on in: the agent had not begun, is no longer run, or the chat has moved to another. Begin the work anew.",
      "NO_SESSION",
    );
  }

  /** Whether the chat is being left for a new session. */
  public startsOver(conversationKey: string): boolean {
    return this.#startingOver.has(conversationKey);
  }

  /** Make a session the chat's; what the one it leaves still asks would take the next message. */
  private async moveTo(conversationKey: string, ref: SessionRef): Promise<boolean> {
    const left = this.current(conversationKey);
    const moved = this.#store.switchTo(conversationKey, ref);
    if (moved && left !== undefined) (await this.#sessions.find(left))?.withdraw();
    return moved;
  }

  /** Whether the session is the chat's. */
  private isCurrent(conversationKey: string, ref: SessionRef): boolean {
    const current = this.current(conversationKey);
    return current !== undefined && sessionKey(ref) === sessionKey(current);
  }

  /** Whether the session is one of the chat's, if not the current one: a provider it goes back to resumes it. */
  public holds(conversationKey: string, ref: SessionRef): boolean {
    return this.#store.session(conversationKey, ref.agent)?.sessionId === ref.sessionId;
  }

  /** A message has come to the chat, and takes its connector a while to read. */
  public arriving(conversationKey: string): Arrival {
    return this.track(conversationKey, "arriving");
  }

  /** Track what a stop of the chat must end before it reaches an agent, until `done`. */
  public sideWork(conversationKey: string): SideWork {
    return this.track(conversationKey, "going");
  }

  /** The same for a message, which may have been on its way since it came. */
  private going(conversationKey: string, arrival: Arrival | undefined): SideWork {
    const work = [...(this.#sideWork.get(conversationKey) ?? [])].find((one) => one === arrival);
    if (work === undefined) return this.sideWork(conversationKey);
    work.state = "going";
    return work;
  }

  private track(conversationKey: string, state: SideWork["state"]): SideWork {
    const controller = new AbortController();
    const all = this.#sideWork.get(conversationKey) ?? new Set();
    this.#sideWork.set(conversationKey, all);
    const work: SideWork = {
      signal: controller.signal,
      state,
      abort: (reason) => {
        if (reason !== shutdown) stopped.add(controller.signal);
        controller.abort(reason);
      },
      done: () => {
        all.delete(work);
        if (all.size === 0 && this.#sideWork.get(conversationKey) === all) {
          this.#sideWork.delete(conversationKey);
        }
      },
    };
    all.add(work);
    return work;
  }

  /**
   * End what is on its way to the chat's agents, or the part that `ends`
   * picks, and of it what came before `by`; false when there was nothing.
   */
  private abort(
    conversationKey: string,
    by?: Arrival,
    ends: (work: SideWork) => boolean = () => true,
    reason?: BridgeError,
  ): boolean {
    const ended: SideWork[] = [];
    for (const work of this.#sideWork.get(conversationKey) ?? []) {
      if (work === by) break;
      if (ends(work)) ended.push(work);
    }
    for (const work of ended) work.abort(reason);
    return ended.length > 0;
  }

  /**
   * The chat's lane, when no message is on its way there and its session does
   * not work. A cron run may, in one of its own.
   */
  private tryIdle(conversationKey: string): Lease | undefined {
    return this.worksIn(conversationKey) ? undefined : this.#lanes.tryAcquire(conversationKey);
  }

  /** Change the chat while holding its lane; refused when the lane could not be had. */
  private async holding<T>(lease: Lease | undefined, change: () => Promise<T>): Promise<T> {
    if (lease === undefined) {
      throw chatBusy();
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
        return await this.dispatch(session, prompt, message.invocation);
      } finally {
        void session.idle().then(async () => await this.#sessions.discard(session));
      }
    });
    await sent.taken;
  }

  /**
   * Send once the chat's session may take the words from this person: idle, or
   * working for them. Someone else's work has its own approvals and reply, so
   * it is waited for, outside the lane, where its person's messages still
   * reach it. The session is then looked up again, since the chat or the agent
   * may have left it. Throws when a stop ends `work` first.
   */
  private async deliver(
    request: ChatRequest,
    invocation: Invocation,
    work: SideWork,
    compose: (session: LiveSession) => Promise<Prompt>,
    queued?: (behind: LiveSession) => void,
  ): Promise<Sent> {
    for (;;) {
      // Looked at first, so that words take their place in the lane at once when none is under way.
      if (this.#restart !== undefined) await this.#restart;
      const { sent, behind } = await this.#lanes.run(request.conversationKey, async () => {
        for (;;) {
          work.signal.throwIfAborted();
          const session = await this.chatSession(request);
          const prompt = await compose(session);
          // Let go meanwhile: once more, with the session as it then is.
          if (!(await this.#sessions.ready(session))) continue;
          // Nothing is awaited from here to the sending: the agent may start work of its own at any time.
          work.signal.throwIfAborted();
          if (!joins(session, invocation)) return { behind: session };
          return { sent: await this.dispatch(session, prompt, invocation) };
        }
      });
      if (sent !== undefined) return sent;
      queued?.(behind);
      work.state = "queued";
      await behind.idle();
      work.state = "going";
    }
  }

  /**
   * Send a prompt, and keep that it is under way, unless it is not to be sent
   * any more. Should that fail, as on a full disk, the person still gets an
   * answer.
   */
  private async dispatch(
    session: LiveSession,
    prompt: Prompt,
    invocation: Invocation,
  ): Promise<Sent> {
    try {
      if (!this.underWay(session, prompt, invocation)) {
        return { view: undefined, taken: Promise.resolve(false) };
      }
    } catch (error) {
      this.#logger.error("Could not keep a turn under way", error);
    }
    return await this.submit(session, prompt, invocation);
  }

  /** Send a prompt, and note what the session was told with it once the agent has taken it in. */
  private async submit(
    session: LiveSession,
    prompt: Prompt,
    invocation: Invocation,
  ): Promise<Sent> {
    const { briefed } = prompt;
    if (briefed !== undefined) session.briefed = briefed;
    // Nothing of it reached the agent: the next message brings it again, unless it is under way.
    const lost = (): void => {
      if (briefed !== undefined && session.briefed === briefed) session.briefed = undefined;
    };
    const failed = (): void => {
      lost();
      if (session.busy || this.#stopping) return;
      try {
        this.over(session, invocation);
      } catch (error) {
        this.#logger.error("Could not keep that a turn ended", error);
      }
    };
    try {
      const { view, taken } = await session.prompt(prompt.blocks, prompt.said, invocation);
      const told = taken.then((took) => {
        if (!took) lost();
        else if (briefed !== undefined) this.told(session, briefed);
        return took;
      });
      told.catch(failed);
      return { view, taken: told };
    } catch (error) {
      failed();
      throw error;
    }
  }

  /** Keep what is on its way to a session; false when it is not to be sent. */
  private underWay(session: LiveSession, prompt: Prompt, invocation: Invocation): boolean {
    const turn = turnIn(session.origin, session.ref, invocation);
    if (turn === undefined) return true;
    return this.#storage.transaction(() => {
      if (prompt.kept?.() === false) return false;
      if (prompt.goesOn !== undefined) return this.#turns.goesOn(prompt.goesOn);
      this.#turns.sent(turn, prompt.said.text);
      return true;
    });
  }

  /** A session's turn has ended: nothing of it is left to go on with. */
  private over(session: LiveSession, invocation: Invocation): void {
    const { owner } = invocation;
    const { origin, ref } = session;
    if (owner === undefined) return;
    this.#turns.end(turnKey(owner, origin.conversationKey, ref.agent, invocation));
  }

  /** The agent has what it was told with a message. It answers all the same when that is not kept. */
  private told(session: LiveSession, briefed: Briefed): void {
    try {
      this.#store.markSeen(session.origin.conversationKey, session.ref, briefed.upTo);
      if (briefed.instructions !== undefined) {
        this.#sessions.instructed(session, briefed.instructions);
      }
    } catch (error) {
      this.#logger.error("Could not keep what a session was told", error);
    }
  }

  /**
   * A chat message as the session takes it: images inline to an agent that
   * takes them, and as files otherwise. A new session is titled after it.
   */
  private async promptFor(session: LiveSession, message: ChatMessage, said: Said): Promise<Prompt> {
    const seesImages = (await session.agent.capabilities()).prompt?.image != null;
    const images = said.attachments.filter((attachment) => seesImages && isInlineImage(attachment));
    const text = messageText(
      said.text,
      message.connector,
      said.attachments.filter((attachment) => !images.includes(attachment)),
    );
    await this.#sessions.title(session, text);
    const incoming: Incoming = {
      role: "user",
      name: message.sender,
      // On record also what the agent sees at once: another one that joins the chat later does not.
      text: messageText(said.text, message.connector, said.attachments),
    };
    if (message.isCommand) {
      return { blocks: await promptBlocks(text, images), said: incoming, briefed: undefined };
    }
    return await this.promptOf(session, incoming, { text, images, context: message.context });
  }

  /** The file of all that was said in a chat. The words go to the agent also when it cannot be written, as on a full disk. */
  private recordOf(conversationKey: string): string | undefined {
    try {
      return this.#transcripts.file(conversationKey);
    } catch (error) {
      this.#logger.error("Could not write a chat's record for its agent", error);
      return undefined;
    }
  }

  /** Words on their way to a session, after what it has not been told of its chat. */
  private async promptOf(
    session: LiveSession,
    said: Incoming,
    message: {
      readonly text?: string;
      readonly images?: readonly InboundAttachment[];
      readonly context?: Readonly<Record<string, string>> | undefined;
    } = {},
  ): Promise<Prompt> {
    const { conversationKey } = session.origin;
    const instructions = await this.#sessions.newInstructions(session);
    const news = instructions === session.briefed?.instructions ? undefined : instructions;
    // A session apart, a scheduled run's or a guest's, does not follow the chat.
    const unseen = this.isCurrent(conversationKey, session.ref) ? this.unseen(session) : undefined;
    const history = handedHistory(
      unseen?.entries ?? [],
      () => this.recordOf(conversationKey),
      (agent) => this.#agents.find(agent)?.name ?? agent,
    );
    const context = {
      ...(news === undefined ? {} : { "wirebot.instructions": changedInstructions(news) }),
      ...(history === undefined ? {} : { "wirebot.conversation": history }),
      ...message.context,
    };
    return {
      blocks: await promptBlocks(message.text ?? said.text, message.images ?? [], context),
      said,
      briefed: { upTo: unseen?.length ?? 0, instructions },
    };
  }

  /** What the chat holds that its session was neither given nor sent. */
  private unseen(session: LiveSession): Unseen {
    const { origin, ref, briefed } = session;
    const seen = this.#store.seen(origin.conversationKey, ref);
    const from = briefed === undefined ? seen : Math.max(seen, briefed.upTo);
    return this.#transcripts.unseen(origin.conversationKey, ref.sessionId, from);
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
   * Send a message Wirebot writes itself, on record already, and wait for its
   * reply. It is refused while the agent works, as on work it started by
   * itself, which would take the message in and answer someone else.
   */
  private async promptAlone(
    session: LiveSession,
    prompt: Prompt,
    invocation: Invocation,
  ): Promise<FinishedReply> {
    const busy = new BridgeError("The session was busy.", "SESSION_BUSY");
    if (session.busy) throw busy;
    const sent = await this.submit(session, prompt, invocation);
    await sent.taken;
    // Always there: a session that is not busy opens a reply for the message.
    if (sent.view === undefined) throw busy;
    return await sent.view.result;
  }

  /**
   * A session's options and commands as they are, or as its next use will have
   * them, without opening it. One its agent no longer has is started again as
   * it was, or as any new one when nothing is on record of it: undefined then.
   */
  private async setupOf(ref: SessionRef): Promise<SessionSetup | undefined> {
    const live = await this.#sessions.find(ref);
    if (live !== undefined) return live;
    const agent = this.#agents.get(ref.agent);
    const setup = await agent.sessionSetup(ref.sessionId).catch(async (error: unknown) => {
      if (!isSessionNotFound(error)) throw error;
      return this.#sessions.remembers(ref) ? await agent.sessionSetup() : undefined;
    });
    if (setup === undefined) return undefined;
    return { ...setup, configOptions: this.#sessions.recorded(ref, setup.configOptions) };
  }

  /** The chat's session, open. One its agent lost is started again as it was, and given the chat's history. */
  private async chatSession(request: ChatRequest): Promise<LiveSession> {
    const ref = this.current(request.conversationKey);
    const session = ref === undefined ? undefined : await this.opened(request, ref);
    if (session !== undefined) return session;
    const created = await this.#sessions.create(ref?.agent ?? this.defaultAgent(), {
      ...request,
      ...(ref === undefined ? {} : { like: ref }),
    });
    this.#store.switchTo(request.conversationKey, created.ref);
    return created;
  }

  /** A new session on the agent and model of the one the chat was in. */
  private async startedOver(request: ChatRequest, ref: SessionRef): Promise<LiveSession> {
    const model = findOption((await this.setupOf(ref))?.configOptions ?? [], "model");
    return await this.#sessions.create(ref.agent, {
      ...request,
      ...(model === undefined ? {} : { preferred: { [model.configId]: model.currentValue } }),
    });
  }

  /**
   * Close the chat's open sessions, with what they left running in the
   * background, once their stopped work has said its last word; one that takes
   * too long over it is left as it is.
   */
  private async closeStopped(conversationKey: string): Promise<void> {
    await Promise.all(
      this.#sessions.of(conversationKey).map(async (session) => {
        await withTimeout(session.idle(), stoppingMs, "It did not stop.").catch(() => undefined);
        if (!session.busy) await this.#sessions.letGo(session);
      }),
    );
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

  /** A session of the chat's, open; undefined when its agent no longer has it. */
  private async opened(request: ChatRequest, ref: SessionRef): Promise<LiveSession | undefined> {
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

/**
 * Refuse a session that lacks an option it was given, or runs in another mode
 * than it was told to. Other values its agent judged as it took them.
 */
function refuseUntaken(session: LiveSession, options: Readonly<Record<string, OptionValue>>): void {
  const { agent, configOptions } = session;
  const mode = findOption(configOptions, "mode");
  for (const [name, value] of Object.entries(options)) {
    const option = findOption(configOptions, name);
    if (option !== undefined && (option !== mode || mode.currentValue === value)) continue;
    throw new BridgeError(
      option === undefined
        ? `${agent.name} has no option ${name}. The agents tool lists its options.`
        : `${agent.name} did not take the mode ${String(value)}.`,
      "OPTION_NOT_TAKEN",
    );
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

/**
 * Whether a message may go to the session's work now: it is idle, or working
 * for the same person. Not for a scheduled run of theirs, whose answer is posted
 * as the run's, not as a reply to them.
 */
function joins(session: LiveSession, invocation: Invocation): boolean {
  if (!session.busy) return true;
  const { owner: working, run } = session.invocation;
  return (
    run === undefined &&
    working !== undefined &&
    invocation.owner !== undefined &&
    sameReference(working, invocation.owner)
  );
}
