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
import { type Arrival, type InboundAttachment, sameReference } from "../core/channel.js";
import { isCommandName } from "../core/commands.js";
import type { ConversationStore } from "../core/conversation-store.js";
import type { WirebotSettings } from "../core/settings-store.js";
import { KeyedSerialQueue, sleep, withTimeout } from "../shared/async.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import type { Atomic } from "../storage/database.js";
import type { VoiceTranscriber } from "../transcription/service.js";
import { changedInstructions } from "./context.js";
import { handedHistory } from "./history.js";
import type { Invocation, ScheduledRunName } from "./invocation.js";
import {
  isInlineImage,
  type Message,
  messageText,
  promptBlocks,
  type Said,
  withTranscripts,
} from "./prompt.js";
import type { Ending, FinishedReply } from "./reply.js";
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
  goesOnNote,
  queuedNote,
  restartingNote,
  transcribingNote,
  WaitingNote,
} from "./waiting.js";

type Lease = Readonly<{ release: () => void }>;

/** Work Wirebot starts for a chat, or a message on its way there: a stop ends it before it reaches the agent. */
interface SideWork extends Arrival {
  abort(): void;
  /** It waits for someone else's work to end, which a stop of that work lets it do. */
  queued: boolean;
}

export interface ChatMessage extends Message {
  readonly conversationKey: string;
  readonly connector: string;
  readonly invocation: Invocation;
  /** The message's own since it came, when that was a while ago. */
  readonly arrival?: Arrival | undefined;
  /** A guest's message gets a session of its own, discarded after the reply. */
  readonly guest: boolean;
  /** What is on record of one that waited as Wirebot stopped. */
  readonly goesOn?: WaitingTurn | undefined;
}

/** The chat a session is opened for. */
export type ChatRequest = Pick<OpenRequest, "conversationKey" | "connector" | "unattended">;

/** What is on record of words from when they are on their way. */
export interface OnRecord {
  /**
   * Writes something with them, once a restart would bring them again. False
   * when they are not to be sent: what they are of was stopped while they waited.
   */
  readonly kept?: ((session: LiveSession) => boolean) | undefined;
  /** The turn that they have waited to begin or to go on with, unless it was stopped. */
  readonly goesOn?: WaitingTurn | undefined;
}

/** A message as it goes to a session: its words, and what the session has not been told. */
interface Prompt extends OnRecord {
  readonly blocks: readonly ContentBlock[];
  readonly said: Incoming;
  readonly briefed: Briefed | undefined;
}

/** Words for a scheduled run's session, which begin a turn there. */
export interface RunWords extends OnRecord {
  /** The schedule's chat. */
  readonly chat: ChatRequest;
  readonly said: Incoming;
  readonly invocation: Invocation & { readonly run: ScheduledRunName };
  /** Ends the turn: a stop of the chat. */
  readonly signal: AbortSignal;
}

export interface ScheduledRun extends RunWords {
  /** The session a heartbeat continues; a cron run starts a new one. */
  readonly session: SessionRef | undefined;
  /** A new session's title. */
  readonly title: string;
}

/** How a scheduled run's turn finished, and who wrote it, as its chat's record keeps it. */
export interface RunAnswer {
  readonly reply: FinishedReply;
  readonly agent: string;
  readonly sessionId: string;
  readonly model?: string | undefined;
}

/** How a turn ended, and when: as its last reply did, or what began it. */
export type TurnEnd = Ending & Pick<FinishedReply, "at">;

type TurnListener = (session: LiveSession, end: TurnEnd, invocation: Invocation) => void;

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

/** Work handed over that was stopped on its way there. */
export function stoppedBefore(): BridgeError {
  return new BridgeError("The task was stopped before it began.");
}

/** Whether a run's error is that it was stopped, not that it failed. */
export function wasStopped(error: unknown): boolean {
  return error instanceof BridgeError && error.code === runStoppedCode;
}

/** The chat cannot be changed while something of it works. */
export function chatBusy(): BridgeError {
  return new BridgeError(
    "Something still runs in this chat. Wait until it ends, or stop it, and try again.",
  );
}

/** The turn that work with an agent in a chat is; undefined for a guest's. */
function turnIn(
  { conversationKey: chat, connector }: ChatRequest,
  agent: string,
  invocation: Invocation,
): NewTurn | undefined {
  const { owner, run, turn } = invocation;
  if (owner === undefined) return undefined;
  const key = turn ?? run?.id ?? turnOf(owner, chat, agent);
  return { key, agent, chat, connector, owner };
}

/** A session's for a scheduled run: nobody can be asked in one of its own. */
function runRequest({ chat, invocation }: RunWords): ChatRequest {
  return { ...chat, unattended: invocation.run.apart };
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
  /** Ends it while it has not begun. */
  readonly signal: AbortSignal;
  /** Kept as its first words go out, with its turn. */
  begun(session: LiveSession): void;
}

/** A scheduled run's place in its lane, and what a stop of its chat ends it by. */
export interface RunLease extends Lease {
  readonly signal: AbortSignal;
}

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

/** A heartbeat waits this long after the last words in its chat. */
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
  /** What is not to go on after a restart, though that could not be kept, as on a full disk: the next message tries again. */
  readonly #givenUp = new Set<WaitingTurn>();
  /** Chats whose new session is being opened. */
  readonly #startingOver = new Set<string>();
  /** A restart under way; new messages and scheduled runs wait for it. */
  #restart: Promise<void> | undefined;
  #stopping = false;
  /** Hears of each turn that ends in a chat's own session, or in a run's: what it writes is kept with its end. */
  public onTurnEnd: TurnListener | undefined;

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
    options.sessions.whileKept = (session, reply, invocation) => {
      // A run's turn ends once its answer is posted, which is for whoever posts it to say.
      const isChats = this.isCurrent(session.origin.conversationKey, session.ref);
      if (session.busy || !isChats || invocation.run !== undefined) return;
      // Cut short by the shutdown, be it after this reply, it goes on after.
      const isWhole = reply.ended === undefined && !session.cutShort;
      if (this.#stopping && !isWhole) return;
      this.over(session, invocation);
      this.onTurnEnd?.(session, reply, invocation);
    };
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

  /** Whether Wirebot is shutting down: what ends now was cut short, and goes on after it. */
  public get isStopping(): boolean {
    return this.#stopping;
  }

  /** Whether the shutdown ended a scheduled run, and not a stop of its chat (`signal`): the next start goes on with it. */
  public hasCutShort(signal: AbortSignal): boolean {
    return this.#stopping && !signal.aborted;
  }

  public defaultAgent(): string {
    const agent = this.#agents.starting(this.#settings().defaultAgent);
    if (agent === undefined) throw new BridgeError("Wirebot runs no providers.");
    return agent.id;
  }

  /** The chat's session; none when it has none, or its agent is no longer run. */
  public current(conversationKey: string): SessionRef | undefined {
    const ref = this.#store.active(conversationKey);
    return ref !== undefined && this.#agents.find(ref.agent) !== undefined ? ref : undefined;
  }

  /** The provider the chat talks to: its session's, or the one a new session starts on. */
  public agentOf(conversationKey: string): string {
    return this.#agents.providerOf(this.agentFor(conversationKey));
  }

  private agentFor(conversationKey: string): string {
    return this.current(conversationKey)?.agent ?? this.defaultAgent();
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
    const startsOver = this.#startingOver.has(key);
    if (this.#restart !== undefined) waiting.show(restartingNote);
    else if (this.#lanes.isBusy(key) && !startsOver) waiting.show(queuedNote);
    // A session that has to open first, or anew on other settings, takes seconds: the reply shows meanwhile.
    else if (startsOver || this.live(key)?.busy !== true) waiting.show();
    const all = [...(this.#sideWork.get(key) ?? [])];
    const work = all.find((one) => one === message.arrival) ?? this.sideWork(key);
    // On record while it waits: a stop of Wirebot, or a crash, would lose it.
    const goesOn = message.goesOn ?? this.putOnRecord(message, request);
    const takeBack = (): void => this.giveUp(goesOn);
    work.signal.addEventListener("abort", takeBack);
    // Voice is turned into words while the chat's session opens.
    const transcribing = this.transcribed(message, waiting);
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
        async (session) => ({
          ...(await this.promptFor(session, message, await transcribing)),
          goesOn,
        }),
        waitsBehind,
      );
      waiting.end();
      await sent.taken;
    } catch (error) {
      const isStopped = work.signal.aborted;
      if (!isStopped && this.#stopping && goesOn !== undefined) {
        // Left on record, for the next start.
        waiting.end(goesOnNote);
        return;
      }
      takeBack();
      // Told to wait by a line in the chat, it has no note to end.
      if (isTold && isStopped) waiting.show();
      waiting.end(isStopped ? "Stopped." : "");
      if (!isStopped) throw error;
    } finally {
      work.done();
    }
  }

  /** Put a message on record as it came; undefined when that fails, as on a full disk. */
  private putOnRecord(message: ChatMessage, request: ChatRequest): WaitingTurn | undefined {
    const turn = turnIn(request, this.agentFor(request.conversationKey), message.invocation);
    if (turn === undefined) return undefined;
    for (const left of this.#givenUp) this.giveUp(left);
    const { sender, text, isCommand, syntheticText, attachments, context } = message;
    const kept = { sender, text, isCommand, syntheticText, attachments, context };
    return this.keep(() => this.#turns.wait({ ...turn, message: kept }));
  }

  /** What waited is not to go on after a restart: it was stopped, or has gone to its agent though that could not be kept. */
  private giveUp(waited: WaitingTurn | undefined): void {
    if (waited === undefined) return;
    this.#givenUp.add(waited);
    const isKept = this.keep(() => {
      this.#turns.giveUp(waited);
      return true;
    });
    if (isKept) this.#givenUp.delete(waited);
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
    const onItsWay = this.abort(conversationKey, by, ({ queued }) => !queued);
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

  /** The chat's session when it is open. A scheduled run of the chat's may be open beside it, in its own. */
  public live(conversationKey: string): LiveSession | undefined {
    return this.#sessions
      .of(conversationKey)
      .find(({ ref }) => this.isCurrent(conversationKey, ref));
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
    // On record before anything is awaited: what goes on after a crash is not for the session left.
    this.keep(() => {
      const left = this.current(key);
      const next = left && this.#sessions.yetToOpen(left);
      this.#store.restart(key, next, this.#transcripts.length(key));
    });
    const resetting = this.#lanes.run(key, async () => {
      await this.cancel(key);
      const ref = this.current(key);
      const [session, begins] = await Promise.all([
        ref === undefined ? undefined : this.inPlaceOf(ref, request),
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
      if ((await this.opened(request, ref)) === undefined) {
        const { name } = this.#agents.get(ref.agent);
        throw new BridgeError(`${name} no longer has that session.`, "SESSION_NOT_FOUND");
      }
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
        const kept = await this.opened(request, known);
        const session =
          kept ??
          (await this.#sessions.create(agentId, {
            ...request,
            options: { model },
            ...(known === undefined ? {} : { starting: this.#sessions.optionsOf(known) }),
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
      const kept = await this.opened(request, this.#store.session(key, agentId));
      const starting = left === undefined ? {} : this.#sessions.optionsOf(left);
      const session = kept ?? (await this.#sessions.create(agentId, { ...request, starting }));
      if (kept !== undefined && left !== undefined) await this.#sessions.takeOptions(kept, left);
      await this.moveTo(key, session.ref);
    });
  }

  /** The agent of a provider's that the chat talks to, or would: the read-only one when the chat is. */
  private agentHere(conversationKey: string, providerId: string): string {
    return this.#agents.variant(providerId, this.isReadOnly(conversationKey));
  }

  /**
   * Why a scheduled run of the chat's has to wait; undefined when it may start.
   * One that revisits a session of the chat's (a heartbeat) waits until the chat
   * has had nothing said and nothing running for a while, so as not to step on
   * the user. One `apart`, in a session of its own (a cron run), does not.
   */
  public holdsUpRun(conversationKey: string, apart: boolean): string | undefined {
    if (this.#stopping || this.#restart !== undefined) return "The providers are restarting.";
    if (apart) return undefined;
    const sessions = this.#sessions.of(conversationKey);
    const isAtWork = this.#lanes.isBusy(conversationKey) || sessions.some(({ busy }) => busy);
    // After a restart, what it was at is on record before it goes on.
    if (isAtWork || this.#turns.hasAny(conversationKey)) {
      return "The conversation is busy.";
    }
    const last = this.#transcripts.lastAt(conversationKey);
    const isQuiet = last === undefined || Date.now() - Date.parse(last) >= quietPeriodMs;
    return isQuiet ? undefined : "The conversation was used recently.";
  }

  /**
   * Take the lane of a scheduled run that may start, to the end of the run: the
   * chat's, or `ownLane` for one apart, beside which the chat goes on. A restart
   * waits for either, as for any lane. Undefined while the run has to wait.
   */
  public takeForRun(conversationKey: string, ownLane?: string): RunLease | undefined {
    if (this.holdsUpRun(conversationKey, ownLane !== undefined) !== undefined) return undefined;
    const lease = this.#lanes.tryAcquire(ownLane ?? conversationKey);
    if (lease === undefined) return undefined;
    const work = this.sideWork(conversationKey);
    return {
      signal: work.signal,
      release: () => {
        work.done();
        lease.release();
      },
    };
  }

  /** Work a scheduled run in the lane taken for it; resolves with how it finished, for its answer to be posted. */
  public async runScheduled({ session: ref, title, ...words }: ScheduledRun): Promise<RunAnswer> {
    const { chat, invocation } = words;
    const request = { ...runRequest(words), options: invocation.run.options ?? {} };
    const session = await (ref === undefined
      ? this.#sessions.create(this.agentFor(chat.conversationKey), request)
      : this.#sessions.resume(ref, request));
    try {
      await this.#sessions.title(session, title);
      const told = await this.tellIn(session, words);
      if (told?.answer !== undefined) return told.answer;
      // The agent may have started work of its own, which would take the prompt in and answer someone else.
      throw told === undefined ? new BridgeError("The session was busy.") : runStopped();
    } catch (error) {
      // Nothing was said: a cron run's new session is not kept.
      if (ref === undefined && session.unused) await this.#sessions.discard(session);
      throw error;
    }
  }

  /**
   * Words in a scheduled run's session, and how the turn they begin ends;
   * undefined while the session works, or is let go. A heartbeat's model and
   * effort are its schedule's: the chat's session gets its own back after,
   * which stay on record meanwhile.
   */
  private async tellIn(session: LiveSession, words: RunWords): Promise<RunTold | undefined> {
    const { said, invocation, signal, kept, goesOn } = words;
    const { apart, options = {} } = invocation.run;
    const isFree = (): boolean => !session.busy && this.#sessions.keeps(session);
    if (!isFree()) return undefined;
    const isLent = !apart && Object.values(options).some((value) => value !== undefined);
    session.lent = isLent;
    try {
      if (isLent) await this.#sessions.applyOptions(session, options);
      const prompt = await this.promptOf(session, said);
      if (signal.aborted || this.#stopping) return { taken: false };
      if (!isFree()) return undefined;
      const sent = await this.dispatch(session, { ...prompt, kept, goesOn }, invocation);
      const taken = await sent.taken;
      // Nobody watches it work: its last message is posted once it is done, or why it is not.
      const reply = await sent.view?.result;
      return { taken, answer: reply && answerOf(session, reply) };
    } finally {
      if (isLent) await this.giveBack(session, words);
    }
  }

  /** A turn that failed let the session go, so it is opened again to take its own options. */
  private async giveBack(session: LiveSession, words: RunWords): Promise<void> {
    try {
      const again = await this.#sessions.resume(session.ref, runRequest(words));
      await this.#sessions.takeOptions(again, session.ref);
    } catch (error) {
      this.#logger.warn("Could not give a session its options back after a scheduled run", {
        error,
      });
    }
    session.lent = false;
  }

  /** Cut every scheduled run short, and keep new ones from starting, for shutdown. */
  public async interruptScheduled(): Promise<void> {
    this.#stopping = true;
    const runs = this.#sessions.all().filter(({ invocation }) => invocation.run !== undefined);
    await Promise.all(runs.map(async (session) => await session.cancel()));
  }

  /**
   * Start a chat with a message of its own, in a session with the options it
   * names. Resolves once the message is on its way; the chat goes on from there
   * as any other does.
   */
  public async begin(work: NewChat): Promise<void> {
    this.refuseWhileRestarting();
    const key = work.chat.conversationKey;
    const opening = this.sideWork(key);
    const start = async (): Promise<void> => {
      const { options, said, invocation } = work;
      const session = await this.#sessions.create(work.agent, { ...work.chat, options });
      const kept = (): boolean => {
        this.#store.switchTo(key, session.ref);
        work.begun(session);
        return true;
      };
      try {
        refuseUntaken(session, options);
        await this.#sessions.title(session, work.title);
        const blocks = await promptBlocks(said.text, [], work.context);
        // Checked with nothing awaited before the prompt: once sent, a stop cancels the session's work.
        if (opening.signal.aborted || work.signal.aborted) throw stoppedBefore();
        const prompt = { blocks, said, briefed: undefined, kept };
        const sent = await this.dispatch(session, prompt, invocation);
        // It has begun: that its agent does not take it in is how it ends.
        sent.taken.catch(() => undefined);
      } catch (error) {
        await this.#sessions.discard(session);
        throw error;
      }
    };
    try {
      await this.#lanes.run(key, start);
    } finally {
      opening.done();
    }
  }

  /** Put such words on record ahead of `tell`, which sends them as the turn this answers. */
  public waiting(request: ChatRequest, said: Incoming, by: Invocation): WaitingTurn | undefined {
    const turn = turnIn(request, this.requireAgent(request.conversationKey), by);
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
      this.requireAgent(key, agent);
      const compose = async (session: LiveSession): Promise<Prompt> => {
        // The chat may have moved to another agent while the words waited.
        this.requireAgent(key, agent);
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
   * post. The signal is that of the caller's `sideWork`, kept until it has
   * posted the end, so that a stop of the chat ends both.
   */
  public async tellRun(ref: SessionRef, words: RunWords): Promise<RunTold> {
    const key = words.chat.conversationKey;
    for (;;) {
      if (this.#restart !== undefined) await this.#restart;
      // A heartbeat holds its chat's lane, whichever session the chat is in by now.
      const isChats = !words.invocation.run.apart || this.isCurrent(key, ref);
      const lane = isChats ? key : sessionKey(ref);
      const { told, behind } = await this.#lanes.run(lane, async () => {
        const session = await this.#sessions.resume(ref, runRequest(words));
        return { told: await this.tellIn(session, words), behind: session };
      });
      if (told !== undefined) return told;
      // Outside the lane, where the person's messages still reach the work. Let go
      // meanwhile, as when the person moves the chat to it, it is looked up again.
      await behind.idle();
    }
  }

  /** Refuse what a session's work asks for while a restart waits for that work: waiting for it would hang both. */
  private refuseWhileRestarting(): void {
    if (this.#restart === undefined && !this.#stopping) return;
    throw new BridgeError("The agents are restarting. Hand the task over once they are back.");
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

  /**
   * Stop what the chat's sessions do, and withdraw what they ask, for someone:
   * from now on none of it goes on after a restart. False when there was nothing.
   */
  private async cancel(conversationKey: string): Promise<boolean> {
    const sessions = this.#sessions.of(conversationKey);
    const stopped = await Promise.all([
      // The agents hear of it first, whatever becomes of the record.
      ...sessions.map(async (session) => await session.cancel()),
      (async () => this.#turns.endIn(conversationKey))(),
    ]);
    return stopped.includes(true);
  }

  /**
   * What no person writes in a chat goes only to the session there, and what
   * a restart cut short only to the agent it was with: a new session, or
   * another agent, may be allowed more.
   */
  public requireAgent(
    conversationKey: string,
    agent = this.current(conversationKey)?.agent,
  ): string {
    if (agent !== undefined && agent === this.agentFor(conversationKey)) return agent;
    throw new BridgeError(
      "There is no session to go on in: the agent had not begun, is no longer run, or the chat has moved to another. Begin the work anew.",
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

  /** Track what a stop of the chat must end before it reaches an agent, until `done`. */
  public sideWork(conversationKey: string): SideWork {
    const controller = new AbortController();
    const all = this.#sideWork.get(conversationKey) ?? new Set();
    this.#sideWork.set(conversationKey, all);
    const work: SideWork = {
      signal: controller.signal,
      queued: false,
      abort: () => controller.abort(),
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
  ): boolean {
    const ended: SideWork[] = [];
    for (const work of this.#sideWork.get(conversationKey) ?? []) {
      if (work === by) break;
      if (ends(work)) ended.push(work);
    }
    for (const work of ended) work.abort();
    return ended.length > 0;
  }

  /**
   * The chat's lane, when no message is on its way there and its session does
   * not work. A cron run may, in one of its own.
   */
  private tryIdle(conversationKey: string): Lease | undefined {
    return this.live(conversationKey)?.busy ? undefined : this.#lanes.tryAcquire(conversationKey);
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
          // Looked at before its voice is words too: one of theirs that waits already is not overtaken.
          if (!joins(session, invocation)) return { behind: session };
          const prompt = await compose(session);
          // Let go meanwhile: once more, with the session as it then is.
          if (!this.#sessions.keeps(session)) continue;
          // Nothing is awaited from here to the sending: the agent may start work of its own at any time.
          work.signal.throwIfAborted();
          if (this.#stopping) throw new BridgeError("Wirebot is stopping.", "STOPPED");
          if (!joins(session, invocation)) return { behind: session };
          return { sent: await this.dispatch(session, prompt, invocation) };
        }
      });
      if (sent !== undefined) return sent;
      queued?.(behind);
      work.queued = true;
      await behind.idle();
      work.queued = false;
    }
  }

  /**
   * Send a prompt, and keep that it is under way, unless it is not to be sent
   * any more. Should that fail, as on a full disk, a person still gets an
   * answer; what something is to be kept with (`kept`) is not sent without. The
   * session has been told what goes along once its agent has taken the prompt in.
   */
  private async dispatch(
    session: LiveSession,
    prompt: Prompt,
    invocation: Invocation,
  ): Promise<Sent> {
    const { briefed, goesOn } = prompt;
    try {
      if (!this.underWay(session, prompt, invocation)) {
        return { view: undefined, taken: Promise.resolve(false) };
      }
    } catch (error) {
      if (prompt.kept !== undefined) throw error;
      this.#logger.error("Could not keep a turn under way", error);
      this.giveUp(goesOn);
    }
    if (briefed !== undefined) session.briefed = briefed;
    /** Nothing of it reached the agent: the next message brings it again, unless it is under way. */
    const lost = (end: Ending): void => {
      if (briefed !== undefined && session.briefed === briefed) session.briefed = undefined;
      if (session.busy || this.#stopping) return;
      const at = new Date().toISOString();
      this.keep(() => {
        if (this.over(session, invocation)) this.onTurnEnd?.(session, { at, ...end }, invocation);
      });
    };
    const { view, taken } = await session.prompt(prompt.blocks, prompt.said, invocation);
    const told = taken.then(
      (took) => {
        if (!took) lost({ ended: "stopped", failure: undefined });
        else if (briefed !== undefined) this.keep(() => this.told(session, briefed));
        return took;
      },
      (error: unknown) => {
        lost({ ended: "failed", failure: errorMessage(error) });
        throw error;
      },
    );
    return { view, taken: told };
  }

  /** Keep what nothing waits for: the work goes on also when that fails, as on a full disk. */
  private keep<T>(write: () => T extends PromiseLike<unknown> ? never : T): T | undefined {
    try {
      return this.#storage.transaction(write);
    } catch (error) {
      this.#logger.error("Could not keep how a chat's work stands", error);
      return undefined;
    }
  }

  /** Keep what is on its way to a session; false when it is not to be sent. */
  private underWay(session: LiveSession, prompt: Prompt, invocation: Invocation): boolean {
    const { origin, ref } = session;
    const turn = turnIn(origin, ref.agent, invocation);
    const { run } = invocation;
    return this.#storage.transaction(() => {
      if (prompt.kept?.(session) === false) return false;
      if (turn === undefined) return true;
      const { goesOn, said } = prompt;
      // Begun already, or its words are on record.
      if (goesOn !== undefined && goesOn.message === undefined) {
        return this.#turns.goesOn(goesOn, turn);
      }
      const own = run === undefined ? turn : { ...turn, run: { ...run, ...ref } };
      this.#turns.sent(own, said.text, goesOn);
      return true;
    });
  }

  /** A session's turn has ended: nothing of it is left to go on with. False when it had ended already. */
  private over({ origin, ref }: LiveSession, invocation: Invocation): boolean {
    const turn = turnIn(origin, ref.agent, invocation);
    return turn !== undefined && this.#turns.end(turn.key);
  }

  /** The agent has what it was told with a message. */
  private told(session: LiveSession, { upTo, instructions }: Briefed): void {
    this.#store.markSeen(session.origin.conversationKey, session.ref, upTo);
    if (instructions !== undefined) this.#sessions.instructed(session, instructions);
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

  /** A session's options and commands as they are, or as its next use will have them, without opening it. */
  private async setupOf(ref: SessionRef): Promise<SessionSetup> {
    const live = await this.#sessions.find(ref);
    if (live !== undefined) return live;
    const setup = await this.#agents.get(ref.agent).sessionSetup();
    return { ...setup, configOptions: this.#sessions.recorded(ref, setup.configOptions) };
  }

  /** The chat's session, open. One its agent lost is started again as it was, and given the chat's history. */
  private async chatSession(request: ChatRequest): Promise<LiveSession> {
    const ref = this.current(request.conversationKey);
    const session = await this.opened(request, ref);
    if (session !== undefined) return session;
    const created = await (ref === undefined
      ? this.#sessions.create(this.defaultAgent(), request)
      : this.inPlaceOf(ref, request));
    this.#store.switchTo(request.conversationKey, created.ref);
    return created;
  }

  /** A new session with what is on record of another: its agent and options. */
  private async inPlaceOf(ref: SessionRef, request: ChatRequest): Promise<LiveSession> {
    const starting = this.#sessions.optionsOf(ref);
    return await this.#sessions.create(ref.agent, { ...request, starting });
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

  /** A session of the chat's, open; undefined when there is none, or its agent no longer has it. */
  private async opened(
    request: ChatRequest,
    ref: SessionRef | undefined,
  ): Promise<LiveSession | undefined> {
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
    );
  }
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
