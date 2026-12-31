/**
 * Opens agent sessions for chats: with Wirebot's tools and the user's MCP
 * servers, Wirebot's part of the system prompt and the user's shared
 * instructions, and the agent's options as the session last had them or as
 * the user has new ones start. Keeps the open ones until they have been quiet
 * for a while, with nothing left in them, or their agent's process ends, and
 * records what is said in them in the chat's transcript. A session it no
 * longer keeps is resumed on its next use.
 */
import type {
  AvailableCommand,
  InitialSessionConfigOption,
  McpServer,
  SessionCapabilities,
  SessionConfigOption,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { AcpAgent } from "../acp/agent.js";
import { isInvalidParams, sessionNotFound } from "../acp/errors.js";
import {
  chosenValue,
  configValue,
  findOption,
  isKnown,
  type KnownOption,
  type OptionValue,
  selectValues,
  valueName,
} from "../acp/options.js";
import type { Agents } from "../agents/registry.js";
import type { WirebotSettings } from "../core/settings-store.js";
import { BridgeError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import type { Atomic } from "../storage/database.js";
import { sessionInstructions, type WorkspacePlace } from "./context.js";
import type { Invocation } from "./invocation.js";
import type { AgentFolders } from "./output-files.js";
import type { FinishedReply } from "./reply.js";
import { LiveSession, type SessionOrigin, type SessionRef, sessionKey } from "./session.js";
import type { SessionRecords } from "./session-records.js";
import type { TranscriptEntry, Transcripts } from "./transcript.js";

/** Wirebot's MCP server, as sessions reach it: each session holds its own bearer token. */
export interface ToolAccess {
  readonly url: string;
  /** Let a token speak for a session, which settles once the agent has opened it. */
  grant(token: string, session: Promise<LiveSession>): void;
  revoke(token: string): void;
}

export interface OpenRequest extends SessionOrigin {
  /** Option values for this session, by option id or category, over the user's defaults. */
  readonly options?: OptionValues;
  /** The same by option id, for values its agent may no longer offer, which it leaves out. */
  readonly preferred?: Readonly<Record<string, OptionValue>>;
  /** A session whose options a new one starts with, in place of the user's defaults: one its agent lost. */
  readonly like?: SessionRef;
  /** A guest's message: nothing said in its session is kept. */
  readonly guest?: boolean;
  /** Nobody can be asked: a scheduled run's session, or a task's it hands on. */
  readonly unattended?: boolean;
}

type OptionValues = Readonly<Record<string, OptionValue | undefined>>;

/** Hears how each reply in a session ended. */
export type ReplyListener = (
  session: LiveSession,
  reply: FinishedReply,
  invocation: Invocation,
) => void;

export interface SessionsOptions {
  readonly storage: Atomic;
  readonly agents: Agents;
  readonly tools: ToolAccess;
  readonly transcripts: Transcripts;
  readonly records: SessionRecords;
  readonly settings: () => WirebotSettings;
  /** As `MessagingChannel.idsOf` says of the session's chat, which its system prompt names. */
  readonly chatIds: (origin: SessionOrigin) => string | undefined;
  /** The folder its agents work in, and what they are told of the workspace. */
  readonly workspace: string;
  readonly place: WorkspacePlace;
  /** The same workspace and its temporary files, by their true paths. */
  readonly folders: AgentFolders;
  readonly outboundDirectory: string;
  readonly container: boolean;
  readonly logger: Logger;
}

interface Grant {
  readonly token: string;
  bind(session: LiveSession): void;
}

interface LiveEntry {
  readonly session: LiveSession;
  readonly token: string;
  request: OpenRequest;
  /** The settings it was opened with, which take opening it anew to change; undefined until it is open. */
  settings: string | undefined;
  /** Settles once the agent has the session open. */
  opened: Promise<void>;
  /** The settings may have changed since it was opened. */
  stale: boolean;
  /** It is waiting to be opened anew, or being. */
  renewing: boolean;
  readonly unlisten: () => void;
  quiet: NodeJS.Timeout | undefined;
}

/** What opening a session tells of it, new or resumed. */
interface Opened {
  readonly configOptions?: readonly SessionConfigOption[];
  readonly availableCommands?: readonly AvailableCommand[];
}

/**
 * How long a session stays open with nothing sent and nothing running. An
 * open session can hold an agent process (Claude runs one per session);
 * resuming it later costs a moment.
 */
const quietCloseMs = 10 * 60 * 1_000;

export class Sessions {
  readonly #options: SessionsOptions;
  readonly #live = new Map<string, LiveEntry>();
  /** Sessions on their way to close: an agent may refuse to open one meanwhile. */
  readonly #closing = new Map<string, Promise<void>>();
  /** Sessions closed before any message reached them: their agents have nothing to resume. */
  readonly #unused = new Set<string>();
  /**
   * Since when each chat's sessions let go were quiet: a chat stays as used as
   * they were. Kept as long as a quiet session is: past that the chat is quiet anyway.
   */
  readonly #letGo = new Map<string, number>();
  readonly #replyKeepers: ReplyListener[] = [];
  readonly #replyListeners: ReplyListener[] = [];

  public constructor(options: SessionsOptions) {
    this.#options = options;
  }

  /** Hear of each reply as it goes on the chat's record: what `keeper` writes is kept with it, or neither is. */
  public whileKept(keeper: ReplyListener): void {
    this.#replyKeepers.push(keeper);
  }

  /** Hear of each reply after that, whether it could be kept or not. */
  public onReply(listener: ReplyListener): void {
    this.#replyListeners.push(listener);
  }

  /** The session, once the agent has it open; undefined when it is not open, or did not open. */
  public async find(ref: SessionRef): Promise<LiveSession | undefined> {
    const entry = this.#live.get(sessionKey(ref));
    if (entry === undefined) return undefined;
    await entry.opened.catch(() => undefined);
    return this.kept(entry) ? entry.session : undefined;
  }

  /** Whether the session is open or opening, so that a message to it need not wait for that. */
  public has(ref: SessionRef): boolean {
    return this.#live.has(sessionKey(ref));
  }

  public all(): readonly LiveSession[] {
    return [...this.#live.values()].map((entry) => entry.session);
  }

  /** The chat's open sessions: its own, a scheduled run's. */
  public of(conversationKey: string): readonly LiveSession[] {
    return this.all().filter((session) => session.origin.conversationKey === conversationKey);
  }

  /** Whether a message can go to the session as it is: it is open, and not on its way to close. */
  public async ready(session: LiveSession): Promise<boolean> {
    await session.opened().catch(() => undefined);
    return this.#live.get(sessionKey(session.ref))?.session === session;
  }

  /** How long the chat has had nothing sent and nothing running in any session; zero while it works. */
  public quietFor(conversationKey: string): number {
    const now = Date.now();
    const letGo = this.#letGo.get(conversationKey);
    return Math.min(
      letGo === undefined ? Number.POSITIVE_INFINITY : now - letGo,
      ...this.of(conversationKey).map((session) => session.quietFor),
    );
  }

  public async create(agentId: string, request: OpenRequest): Promise<LiveSession> {
    const agent = this.#options.agents.get(agentId);
    const grant = this.grant();
    try {
      const { response, settings, given } = await this.openNew(agent, request, grant.token);
      const entry = this.register(agent, response.sessionId, request, grant);
      entry.settings = settings;
      const { session } = entry;
      opened(session, response);
      session.titled = false;
      session.unused = true;
      if (given !== undefined) this.instructed(session, given);
      await this.applyOptions(session, request.options ?? {}).catch(async (error: unknown) => {
        await this.discard(session);
        throw error;
      });
      return session;
    } catch (error) {
      this.#options.tools.revoke(grant.token);
      throw error;
    }
  }

  /** A new session of the agent's, on the settings as they are by the time it is open. */
  private async openNew(agent: AcpAgent, request: OpenRequest, token: string) {
    const [, context, capabilities] = await Promise.all([
      this.#options.agents.share(agent.id),
      agent.context(),
      agent.capabilities(),
    ]);
    const before = request.like === undefined ? [] : this.#options.records.options(request.like);
    const starting =
      before.length > 0
        ? before
        : Object.entries({
            // Named first too, since a model decides what the others can be.
            ...request.preferred,
            ...this.#options.settings().agentOptions[this.#options.agents.providerOf(agent.id)],
            ...request.preferred,
          });
    for (;;) {
      const opening = await this.opening(capabilities, agent, request, token);
      const { params, settings, instructions } = opening;
      const response = await context.request("session/new", {
        ...params,
        ...initialOptions(capabilities, starting),
      });
      const now = await this.opening(capabilities, agent, request, token);
      if (now.settings === settings) {
        const given = capabilities.systemPrompt == null ? undefined : instructions;
        return { response, settings, given };
      }
      // An MCP server came or went meanwhile. Nobody knows of this session yet: another takes its place.
      await this.quietly(response.sessionId, async () => await agent.discard(response.sessionId));
    }
  }

  /**
   * Title a new session after its first message. Titling it first also
   * spares the agent a model call of its own to write one.
   */
  public async title(session: LiveSession, text: string): Promise<void> {
    if (session.titled) return;
    session.titled = true;
    const title = (text.trim().split("\n")[0] ?? "").slice(0, 80) || "Chat";
    await session.agent
      .setTitle(session.ref.sessionId, title)
      .catch((error: unknown) =>
        this.#options.logger.debug("Could not title a session", { error }),
      );
  }

  /** The session, open on its agent, with the options it last had. */
  public async resume(ref: SessionRef, request: OpenRequest): Promise<LiveSession> {
    const key = sessionKey(ref);
    if (this.#unused.has(key)) throw sessionNotFound(ref.sessionId);
    const known = this.#live.get(key);
    if (known !== undefined) {
      known.session.touch();
      await known.opened;
      if (!(await this.ready(known.session))) return await this.resume(ref, request);
      // A run's session the chat goes on in: its agent may ask now.
      if (known.request.unattended === true && request.unattended !== true) {
        known.request = request;
        this.renew(known);
      }
      return known.session;
    }
    const closing = this.#closing.get(key);
    if (closing !== undefined) {
      await closing;
      return await this.resume(ref, request);
    }
    const entry = this.register(
      this.#options.agents.get(ref.agent),
      ref.sessionId,
      request,
      this.grant(),
    );
    entry.opened = this.open(entry);
    try {
      await entry.opened;
      return entry.session;
    } catch (error) {
      this.forget(entry);
      throw error;
    }
  }

  /**
   * The settings have changed: open the sessions that run on what they were
   * anew. One that works, runs something or waits for an answer goes on, and
   * is opened anew once it is free.
   */
  public refresh(): void {
    for (const entry of this.#live.values()) {
      entry.opened.then(
        () => this.renew(entry),
        () => undefined,
      );
    }
  }

  /** Close a session with all it runs, the background included; its next use resumes it. */
  public async letGo(session: LiveSession): Promise<void> {
    const entry = this.#live.get(sessionKey(session.ref));
    if (entry?.session === session) await this.close(entry);
  }

  /** End a session for good: a guest's message's, or one that could not start its work. */
  public async discard(session: LiveSession): Promise<void> {
    const entry = this.#live.get(sessionKey(session.ref));
    if (entry?.session === session) this.forget(entry);
    const { sessionId } = session.ref;
    await this.quietly(sessionId, async () => await session.agent.discard(sessionId));
    this.#options.records.forget(session.ref);
  }

  /**
   * Set options by id or category ("model", "thought_level"). An option the
   * agent does not have is skipped; a value it does not offer, it refuses.
   */
  public async applyOptions(session: LiveSession, values: OptionValues): Promise<void> {
    await session.opened();
    const context = await session.agent.context();
    for (const [name, value] of Object.entries(values)) {
      const option = findOption(session.configOptions, name);
      if (option === undefined || value === undefined) continue;
      const response = await context
        .request("session/set_config_option", {
          sessionId: session.ref.sessionId,
          configId: option.configId,
          ...configValue(value),
        })
        .catch((error: unknown) => {
          throw refusal(session.agent.name, option, value, error);
        });
      session.configOptions = response.configOptions;
    }
  }

  /** Give a session the options another of its provider's has. */
  public async takeOptions(session: LiveSession, from: SessionRef): Promise<void> {
    const own = new Map(
      session.configOptions.filter(isKnown).map((option) => [option.configId, option.currentValue]),
    );
    const others = this.#options.records
      .options(from)
      .filter(([id, value]) => own.get(id) !== value);
    await this.applyOptions(session, Object.fromEntries(others));
  }

  /** Whether the options a session last had are on record. */
  public remembers(ref: SessionRef): boolean {
    return this.#options.records.options(ref).length > 0;
  }

  /**
   * The options of a session that is not open as it will have them once it is:
   * an agent asked of one may tell the values new ones start with.
   */
  public recorded(
    ref: SessionRef,
    options: readonly SessionConfigOption[],
  ): readonly SessionConfigOption[] {
    const values = new Map(this.#options.records.options(ref));
    return options.map((option) => {
      if (!isKnown(option)) return option;
      const currentValue = chosenValue(option, values.get(option.configId)) ?? option.currentValue;
      return { ...option, currentValue } as SessionConfigOption;
    });
  }

  /**
   * The instructions of Wirebot and the user, when they are not the ones the
   * session was given: they have changed since, or the agent takes none as it
   * opens a session.
   */
  public async newInstructions(session: LiveSession): Promise<string | undefined> {
    const text = await this.instructions(session.agent, session.origin);
    return this.#options.records.hasInstructions(session.ref, text) ? undefined : text;
  }

  /** The session was given these instructions. */
  public instructed(session: LiveSession, text: string): void {
    this.#options.records.noteInstructions(session, text);
  }

  /** Open a session the agent keeps, on the settings as they are. */
  private async open(entry: LiveEntry): Promise<void> {
    const { agent, ref } = entry.session;
    const [, context, capabilities] = await Promise.all([
      this.#options.agents.share(ref.agent),
      agent.context(),
      agent.capabilities(),
    ]);
    const { params, settings } = await this.opening(
      capabilities,
      agent,
      entry.request,
      entry.token,
    );
    // Let go meanwhile, as by `/new`: opened now, nobody would close it.
    if (!this.kept(entry)) return;
    const response = await context.request("session/resume", {
      sessionId: ref.sessionId,
      ...params,
      ...initialOptions(capabilities, this.#options.records.options(ref)),
    });
    entry.settings = settings;
    opened(entry.session, response);
  }

  /** Open a session anew once it is free, unless it runs on the settings as they are. */
  private renew(entry: LiveEntry): void {
    entry.stale = true;
    if (entry.renewing) return;
    entry.renewing = true;
    void this.renewWhenFree(entry).catch((error: unknown) => {
      this.#options.logger.warn("Could not open a session anew after a change of the settings", {
        session: entry.session.ref.sessionId,
        error,
      });
    });
  }

  private async renewWhenFree(entry: LiveEntry): Promise<void> {
    try {
      // Changed again meanwhile: once more.
      while (entry.stale && this.kept(entry)) {
        await entry.session.reopen(async () => {
          entry.stale = false;
          if (this.kept(entry)) await this.reopen(entry);
        });
      }
    } finally {
      entry.renewing = false;
    }
  }

  private async reopen(entry: LiveEntry): Promise<void> {
    const { agent, ref, unused } = entry.session;
    try {
      const capabilities = await agent.capabilities();
      const { settings } = await this.opening(capabilities, agent, entry.request, entry.token);
      if (settings === entry.settings || !this.kept(entry)) return;
      if (unused) return await this.close(entry);
      // An agent takes other MCP servers, and drops the ones gone, only as it opens a session.
      await agent.close(ref.sessionId);
      await this.open(entry);
    } catch (error) {
      // Its next use opens it, or tells the person why it cannot be.
      this.forget(entry);
      throw error;
    }
  }

  private register(
    agent: AcpAgent,
    sessionId: string,
    request: OpenRequest,
    grant: Grant,
  ): LiveEntry {
    /** Work goes on when what it says cannot be kept, as on a full disk. */
    const keeping = (write: () => void): void => {
      try {
        this.#options.storage.transaction(write);
      } catch (error) {
        this.#options.logger.error("Could not keep what a session said", error);
      }
    };
    const keep = (entry: Omit<TranscriptEntry, "at">): void => {
      if (request.guest === true) return;
      const at = new Date().toISOString();
      this.#options.transcripts.append(request.conversationKey, { at, ...entry });
    };
    const record = (
      invocation: Invocation,
      said: Omit<TranscriptEntry, "at" | "session">,
    ): void => {
      // A scheduled run's prompt is the schedule's, and its answer is kept as it is posted.
      if (invocation.run !== undefined) return;
      keep({ agent: agent.id, ...modelOf(session.configOptions), session: sessionId, ...said });
    };
    // Of no session, so this one is given it too, with the next message.
    const note = (text: string): void => keep({ role: "wirebot", text: `[Wirebot] ${text}` });
    const session: LiveSession = new LiveSession(
      agent,
      sessionId,
      { conversationKey: request.conversationKey, connector: request.connector },
      {
        agentName: agent.name,
        ...this.#options.folders,
        outboundDirectory: this.#options.outboundDirectory,
        logger: this.#options.logger,
      },
      {
        accepted: (said, invocation) => keeping(() => record(invocation, said)),
        answered: (exchanges, invocation) => {
          const { ownerName: name } = invocation;
          keeping(() => {
            for (const { question, answer } of exchanges) {
              record(invocation, {
                role: "user",
                ...(name === undefined ? {} : { name }),
                text: `Asked: ${question}\nAnswered: ${answer}`,
              });
            }
          });
        },
        replied: (reply, invocation) => {
          keeping(() => {
            const entry = replyEntry(reply);
            if (entry !== undefined) record(invocation, entry);
            if (reply.unattached !== undefined) note(reply.unattached);
            for (const keeper of this.#replyKeepers) keeper(session, reply, invocation);
          });
          for (const listener of this.#replyListeners) listener(session, reply, invocation);
        },
        configured: () => {
          if (!session.lent) keeping(() => this.#options.records.noteOptions(session));
        },
        // Let go now, as after a quiet while: its next use resumes it.
        ended: () => void this.close(entry),
      },
      (asked, options) => this.#options.agents.ownCheckAnswer(agent.id, options, asked),
    );
    grant.bind(session);
    const entry: LiveEntry = {
      session,
      token: grant.token,
      request,
      settings: undefined,
      opened: Promise.resolve(),
      stale: false,
      renewing: false,
      unlisten: agent.listen(sessionId, session),
      quiet: undefined,
    };
    this.#live.set(sessionKey(session.ref), entry);
    this.closeWhenQuiet(entry, quietCloseMs);
    return entry;
  }

  /**
   * Close the session once it has been quiet long enough, with nothing that
   * closing would end; its agent keeps it, to resume.
   */
  private closeWhenQuiet(entry: LiveEntry, delayMs: number): void {
    const { session } = entry;
    entry.quiet = setTimeout(() => {
      const left = session.free ? quietCloseMs - session.quietFor : quietCloseMs;
      if (left > 0) this.closeWhenQuiet(entry, left);
      else void this.close(entry);
    }, delayMs);
    entry.quiet.unref();
  }

  /**
   * Close a session the agent keeps, so it can be resumed. One let go already
   * is left alone: the chat may have it open again by now.
   */
  private async close(entry: LiveEntry): Promise<void> {
    const { session } = entry;
    if (!this.forget(entry)) return;
    const { sessionId } = session.ref;
    const key = sessionKey(session.ref);
    if (session.unused) this.#unused.add(key);
    const closing = this.quietly(sessionId, async () => await session.agent.close(sessionId));
    this.#closing.set(key, closing);
    await closing;
    if (this.#closing.get(key) === closing) this.#closing.delete(key);
  }

  /** Ask the agent to close or delete a session; it may have done so itself. */
  private async quietly(sessionId: string, ending: () => Promise<void>): Promise<void> {
    await ending().catch((error: unknown) => {
      this.#options.logger.debug("Could not close a session", { session: sessionId, error });
    });
  }

  private kept(entry: LiveEntry): boolean {
    return this.#live.get(sessionKey(entry.session.ref)) === entry;
  }

  /** Stop keeping a session; false when it was not kept under this entry. */
  private forget(entry: LiveEntry): boolean {
    const { session } = entry;
    if (!this.kept(entry)) return false;
    this.#live.delete(sessionKey(session.ref));
    this.noteQuiet(session);
    this.#options.tools.revoke(entry.token);
    entry.unlisten();
    clearTimeout(entry.quiet);
    return true;
  }

  private noteQuiet(session: LiveSession): void {
    const now = Date.now();
    const key = session.origin.conversationKey;
    this.#letGo.set(key, Math.max(this.#letGo.get(key) ?? 0, now - session.quietFor));
    for (const [chat, since] of this.#letGo) {
      if (now - since >= quietCloseMs) this.#letGo.delete(chat);
    }
  }

  /**
   * A token to Wirebot's tools for a session about to open. It is granted
   * first, since an agent may connect to its MCP servers while it opens one.
   */
  private grant(): Grant {
    const token = crypto.randomUUID();
    const session = Promise.withResolvers<LiveSession>();
    this.#options.tools.grant(token, session.promise);
    return { token, bind: session.resolve };
  }

  /** Wirebot's part of a session's system prompt, with the user's shared instructions. */
  private async instructions(agent: AcpAgent, origin: SessionOrigin): Promise<string> {
    return sessionInstructions({
      connector: origin.connector,
      chatIds: this.#options.chatIds(origin),
      agentName: agent.name,
      remoteClient: this.#options.settings().remoteClientContext,
      container: this.#options.container,
      readOnly: this.#options.agents.isReadOnly(agent.id),
      workspace: this.#options.place,
      shared: await this.#options.agents.sharedInstructions(),
    });
  }

  /**
   * What opening a session sends, new or resumed; `settings` tells the part of
   * it that a session must be opened anew to change.
   */
  private async opening(
    capabilities: SessionCapabilities,
    agent: AcpAgent,
    request: OpenRequest,
    token: string,
  ) {
    const meta = this.#options.agents.profile(agent.id).sessionMeta?.(request.unattended === true);
    const instructions = await this.instructions(agent, request);
    const wirebot: McpServer = {
      type: "http",
      name: "wirebot",
      url: this.#options.tools.url,
      headers: [{ name: "Authorization", value: bearer(token) }],
    };
    const mcpServers = [wirebot, ...this.#options.settings().mcpServers].filter((server) =>
      supportsMcp(capabilities, server),
    );
    return {
      settings: JSON.stringify([mcpServers, meta]),
      instructions,
      params: {
        cwd: this.#options.workspace,
        mcpServers,
        ...(meta === undefined ? {} : { _meta: meta }),
        ...(capabilities.systemPrompt == null || instructions.length === 0
          ? {}
          : {
              systemPrompt: {
                mode: "append",
                content: [{ type: "text" as const, text: instructions }],
              },
            }),
      },
    };
  }
}

/** Options and commands as the agent opened the session with them: none when it names none. */
function opened(session: LiveSession, response: Opened): void {
  session.configOptions = response.configOptions ?? [];
  session.availableCommands = response.availableCommands ?? [];
}

/** A reply as the chat's record keeps it; none when the agent said and did nothing. */
function replyEntry(
  reply: FinishedReply,
): Omit<TranscriptEntry, "agent" | "model" | "session"> | undefined {
  const { at, text, files, did, ended, failure } = reply;
  const said = text.length > 0 || files.length > 0;
  if (!said && did === undefined && failure === undefined) return undefined;
  return {
    at,
    role: "agent",
    text,
    ...(files.length === 0 ? {} : { files }),
    ...(did === undefined ? {} : { did }),
    ...(ended === undefined ? {} : { ended }),
    ...(failure === undefined ? {} : { failure }),
  };
}

function bearer(token: string): string {
  return `Bearer ${token}`;
}

/** The agent's refusal of a value, with the values it offers. */
function refusal(agentName: string, option: KnownOption, value: OptionValue, error: unknown) {
  if (!isInvalidParams(error) || option.type !== "select") return error;
  const offered = selectValues(option)
    .map((entry) => entry.value)
    .join(", ");
  return new BridgeError(
    `${agentName} has no ${option.name.toLowerCase()} ${String(value)}. It offers: ${offered}.`,
    "UNKNOWN_VALUE",
    { cause: error },
  );
}

/** Whether the agent takes this MCP server's transport. */
function supportsMcp(capabilities: SessionCapabilities, server: McpServer): boolean {
  const transports: Readonly<Record<string, unknown>> = { ...capabilities.mcp };
  return transports[server.type] != null;
}

/** Option values a session opens with, where the agent takes them. */
function initialOptions(
  capabilities: SessionCapabilities,
  values: readonly (readonly [string, OptionValue])[],
): { readonly configOptions?: InitialSessionConfigOption[] } {
  if (capabilities.options == null || values.length === 0) return {};
  return {
    configOptions: values.map(([configId, value]) => ({ configId, ...configValue(value) })),
  };
}

/** The model a session's options name, as the chat's record keeps it. */
export function modelOf(options: readonly SessionConfigOption[]): { readonly model?: string } {
  const model = findOption(options, "model");
  return model === undefined ? {} : { model: valueName(model, model.currentValue) };
}
