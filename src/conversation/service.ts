/**
 * Chats and the agent sessions behind them: which session a chat is in,
 * sending its messages, switching agents and models, running scheduled work
 * without stepping on the user, and consulting another model.
 */
import { createHash } from "node:crypto";
import type { AvailableCommand } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { isSessionNotFound } from "../acp/errors.js";
import { findOption, type KnownOption, valueName } from "../acp/options.js";
import type { Agents } from "../agents/registry.js";
import type { InboundAttachment } from "../core/channel.js";
import type { ConversationStore } from "../core/conversation-store.js";
import type { WirebotSettings } from "../core/settings-store.js";
import { KeyedSerialQueue, withTimeout } from "../shared/async.js";
import { BridgeError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import type { VoiceTranscriber } from "../transcription/service.js";
import type { Invocation } from "./invocation.js";
import { isInlineImage, messageText, promptBlocks, withTranscripts } from "./prompt.js";
import type { FinishedReply } from "./reply.js";
import { type LiveSession, type SessionRef, sessionKey } from "./session.js";
import type { OpenRequest, Sessions } from "./sessions.js";

export interface ChatMessage {
  readonly conversationKey: string;
  readonly connector: string;
  /** The chat's id for the message, so a redelivered one is not sent twice. */
  readonly messageId: string;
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
}

export interface ScheduledReply extends FinishedReply {
  readonly session: SessionRef;
}

export type BackgroundLease =
  | { readonly acquired: true; readonly release: () => void }
  | { readonly acquired: false; readonly reason: string; readonly retryAt: Date };

export interface ModelChoice {
  readonly agent: string;
  readonly agentName: string;
  readonly option: KnownOption | undefined;
  /** The model in use, as a person reads it. */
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
const consultationTimeoutMs = 10 * 60 * 1_000;

export class Conversations {
  readonly #agents: Agents;
  readonly #sessions: Sessions;
  readonly #store: ConversationStore;
  readonly #settings: () => WirebotSettings;
  readonly #transcriber: VoiceTranscriber | undefined;
  readonly #logger: Logger;
  readonly #waiting = new Map<string, number>();
  readonly #lastForeground = new Map<string, number>();
  /** Sessions a scheduled run holds; a chat message waits for their release. */
  readonly #scheduled = new KeyedSerialQueue();

  public constructor(options: ConversationsOptions) {
    this.#agents = options.agents;
    this.#sessions = options.sessions;
    this.#store = options.store;
    this.#settings = options.settings;
    this.#transcriber = options.transcriber;
    this.#logger = options.logger;
  }

  /** Whether any agent is working. */
  public get busy(): boolean {
    return this.#sessions.all().some((session) => session.busy);
  }

  public defaultAgent(): string {
    const agent = this.#agents.starting(this.#settings().defaultAgent);
    if (agent === undefined) throw new BridgeError("Wirebot runs no agents.", "NO_AGENTS");
    return agent.id;
  }

  public current(conversationKey: string): SessionRef | undefined {
    return this.#store.active(conversationKey);
  }

  /** The agent the chat talks to: its session's, or the one a new session starts on. */
  public agentOf(conversationKey: string): string {
    return this.current(conversationKey)?.agent ?? this.defaultAgent();
  }

  public async send(message: ChatMessage): Promise<void> {
    const key = message.conversationKey;
    this.#waiting.set(key, (this.#waiting.get(key) ?? 0) + 1);
    try {
      const request = { conversationKey: key, connector: message.connector };
      const [session, said] = await Promise.all([
        message.guest
          ? this.#sessions.create(this.defaultAgent(), request)
          : this.chatSession(request),
        withTranscripts(
          message.text,
          message.syntheticText,
          message.attachments,
          this.#transcriber,
          this.#logger,
        ),
      ]);
      // A scheduled run holding the session goes first.
      await this.#scheduled.run(sessionKey(session.ref), async () => undefined);
      // Images go inline to an agent that takes them, and as files to one that does not.
      const seesImages = (await session.agent.capabilities()).prompt?.image != null;
      const images = message.attachments.filter(
        (attachment) => seesImages && isInlineImage(attachment),
      );
      const text = messageText(
        said,
        message.connector,
        message.attachments.filter((attachment) => !images.includes(attachment)),
      );
      const blocks = await promptBlocks(text, images, message.context);
      await this.#sessions.title(session, text);
      await session.prompt(
        blocks,
        text,
        message.invocation,
        idempotencyKey(key, message.messageId),
      );
      if (message.guest)
        void session.idle().then(async () => await this.#sessions.discard(session));
    } finally {
      const waiting = (this.#waiting.get(key) ?? 1) - 1;
      if (waiting > 0) this.#waiting.set(key, waiting);
      else this.#waiting.delete(key);
      this.#lastForeground.set(key, Date.now());
    }
  }

  public async stop(conversationKey: string): Promise<boolean> {
    const ref = this.current(conversationKey);
    const session = ref === undefined ? undefined : this.#sessions.find(ref);
    return (await session?.cancel()) ?? false;
  }

  /** Start the chat over in a new session, on the same agent and model. */
  public async reset(request: ChatRequest): Promise<void> {
    const ref = this.current(request.conversationKey);
    if (ref === undefined) return;
    const model = findOption(this.#sessions.find(ref)?.configOptions ?? [], "model")?.currentValue;
    const session = await this.#sessions.create(ref.agent, { ...request, options: { model } });
    await this.moveTo(request.conversationKey, session.ref);
  }

  public async back(conversationKey: string): Promise<SessionRef | undefined> {
    const left = this.current(conversationKey);
    const ref = await this.#store.back(conversationKey);
    if (ref !== undefined && left !== undefined) this.leave(conversationKey, left);
    return ref;
  }

  public async activate(conversationKey: string, ref: SessionRef): Promise<boolean> {
    return await this.moveTo(conversationKey, ref);
  }

  /** The agent's commands (`/compact`, `/review`…) available in the chat's session. */
  public commands(conversationKey: string): readonly AvailableCommand[] {
    const ref = this.current(conversationKey);
    return (ref === undefined ? undefined : this.#sessions.find(ref)?.availableCommands) ?? [];
  }

  /** An agent's model option: the session's own when the chat is on that agent. */
  public async modelChoice(conversationKey: string, agentId: string): Promise<ModelChoice> {
    const agent = this.#agents.get(agentId);
    const ref = this.current(conversationKey);
    const live = ref?.agent === agentId ? this.#sessions.find(ref) : undefined;
    const options = live?.configOptions ?? (await agent.sessionOptions());
    const option = findOption(options, "model");
    const model = option === undefined ? undefined : valueName(option, option.currentValue);
    return { agent: agentId, agentName: agent.name, option, model };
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
    const agentName = this.#agents.get(agentId).name;
    const ref = this.current(request.conversationKey);
    if (ref?.agent === agentId) {
      const session = await this.#sessions.resume(ref, request);
      await this.#sessions.applyOptions(session, { model });
      return { kind: "changed", agentName };
    }
    const handoff = ref === undefined ? undefined : this.#agents.get(ref.agent).name;
    const session = await this.#sessions.create(agentId, {
      ...request,
      handoff,
      options: { model },
    });
    await this.moveTo(request.conversationKey, session.ref);
    return { kind: "switched", agentName };
  }

  /** Whether scheduled work may run now without getting in the user's way. */
  public tryAcquireBackground(
    conversationKey: string,
    ref: SessionRef | undefined,
  ): BackgroundLease {
    const now = Date.now();
    const retryAt = new Date(now + quietPeriodMs);
    if ((this.#waiting.get(conversationKey) ?? 0) > 0) {
      return { acquired: false, reason: "A user message is waiting.", retryAt };
    }
    const last = this.#lastForeground.get(conversationKey);
    if (last !== undefined && now - last < quietPeriodMs) {
      return {
        acquired: false,
        reason: "The conversation was used recently.",
        retryAt: new Date(last + quietPeriodMs),
      };
    }
    if (ref === undefined) return { acquired: true, release: () => undefined };
    const lease =
      this.#sessions.find(ref)?.busy === true
        ? undefined
        : this.#scheduled.tryAcquire(sessionKey(ref));
    if (lease === undefined) {
      return { acquired: false, reason: "The conversation is busy.", retryAt };
    }
    return { acquired: true, release: lease.release };
  }

  public async runScheduled(turn: ScheduledTurn): Promise<ScheduledReply> {
    const request: OpenRequest = {
      conversationKey: turn.conversationKey,
      connector: turn.connector,
    };
    const session =
      turn.session === undefined
        ? await this.#sessions.create(this.agentOf(turn.conversationKey), request)
        : await this.#sessions.resume(turn.session, request);
    try {
      return await this.runIn(session, turn);
    } finally {
      // A run's own session, or a chat's the chat has left, is closed once it ends.
      this.leave(turn.conversationKey, session.ref);
    }
  }

  private async runIn(session: LiveSession, turn: ScheduledTurn): Promise<ScheduledReply> {
    await this.#sessions.applyOptions(session, { model: turn.model, thought_level: turn.effort });
    const blocks = await promptBlocks(turn.prompt, []);
    await this.#sessions.title(session, turn.title);
    const view = await session.prompt(blocks, turn.prompt, turn.invocation);
    if (view === undefined) throw new BridgeError("The session was busy.", "SESSION_BUSY");
    const reply = await view.result.promise;
    if (reply.stopReason === "cancelled") {
      await reply.dispose();
      throw new BridgeError("The scheduled run was stopped.", "INTERRUPTED");
    }
    return { ...reply, session: session.ref };
  }

  /** Stop every scheduled run, for shutdown. */
  public async interruptScheduled(): Promise<void> {
    await Promise.all(
      this.#sessions
        .all()
        .filter((session) => session.busy && session.invocation.responder === undefined)
        .map(async (session) => await session.cancel().catch(() => false)),
    );
  }

  /** Ask another model, in a session of its own that can read the chat but changes nothing. */
  public async consult(
    from: LiveSession,
    agentId: string,
    model: string | undefined,
    question: string,
  ): Promise<string> {
    const profile = this.#agents.profile(agentId);
    const session = await this.#sessions.create(agentId, {
      ...from.origin,
      instructions: `${from.agent.name} is asking for your view on the user's work. Answer it directly; you can read files and this chat's history, but you cannot change anything.`,
      options: { mode: profile.readOnlyMode, model },
      consultation: true,
    });
    try {
      if (findOption(session.configOptions, "mode")?.currentValue !== profile.readOnlyMode) {
        throw new BridgeError(
          `${profile.name} has no mode that keeps it from changing anything.`,
          "NO_READ_ONLY_MODE",
        );
      }
      await this.#sessions.title(session, `Asked by ${from.agent.name}: ${question}`);
      const view = await session.prompt([{ type: "text", text: question }], question, {});
      if (view === undefined)
        throw new BridgeError("The consulted session was busy.", "SESSION_BUSY");
      const reply = await withTimeout(
        view.result.promise,
        consultationTimeoutMs,
        "The consulted model took too long.",
      );
      await reply.dispose();
      return reply.text.length > 0 ? reply.text : `${profile.name} gave no answer.`;
    } finally {
      await this.#sessions.discard(session);
    }
  }

  /** Wait for running work to finish, then restart every agent. */
  public async restartAgents(): Promise<void> {
    await Promise.all(this.#sessions.all().map(async (session) => await session.idle()));
    await Promise.all(this.#agents.list().map(async (agent) => await agent.restart()));
  }

  private async chatSession(request: OpenRequest): Promise<LiveSession> {
    const ref = this.current(request.conversationKey);
    if (ref !== undefined) {
      try {
        return await this.#sessions.resume(ref, request);
      } catch (error) {
        if (!isSessionNotFound(error)) throw error;
        this.#logger.info("The agent no longer has the chat's session; starting a new one", {
          conversation: request.conversationKey,
        });
      }
    }
    const session = await this.#sessions.create(ref?.agent ?? this.defaultAgent(), request);
    await this.moveTo(request.conversationKey, session.ref);
    return session;
  }

  /** Make `ref` the chat's session, leaving the one it had. */
  private async moveTo(conversationKey: string, ref: SessionRef): Promise<boolean> {
    const left = this.current(conversationKey);
    const moved = await this.#store.switchTo(conversationKey, ref);
    if (moved && left !== undefined) this.leave(conversationKey, left);
    return moved;
  }

  /**
   * Close a session the chat is not on, once its work ends, unless the chat
   * has come back to it by then. Its agent keeps it, so it can be resumed.
   */
  private leave(conversationKey: string, ref: SessionRef): void {
    const session = this.#sessions.find(ref);
    if (session === undefined) return;
    const inUse = (): boolean => {
      const current = this.current(conversationKey);
      return current !== undefined && sessionKey(current) === sessionKey(ref);
    };
    void session.idle().then(async () => {
      if (!inUse()) await this.#sessions.close(session);
    });
  }
}

function idempotencyKey(conversationKey: string, messageId: string): string {
  return createHash("sha256")
    .update(conversationKey)
    .update("\0")
    .update(messageId)
    .digest("hex")
    .slice(0, 40);
}
