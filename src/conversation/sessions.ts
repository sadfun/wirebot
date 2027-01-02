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
  configValue,
  findOption,
  type KnownOption,
  type OptionValue,
  selectValues,
  valueName,
} from "../acp/options.js";
import type { Agents } from "../agents/registry.js";
import type { WirebotSettings } from "../core/settings-store.js";
import { KeyedSerialQueue } from "../shared/async.js";
import { BridgeError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import type { Atomic } from "../storage/database.js";
import { sessionInstructions } from "./context.js";
import type { Invocation } from "./invocation.js";
import type { FinishedReply } from "./reply.js";
import { LiveSession, type SessionOrigin, type SessionRef, sessionKey } from "./session.js";
import type { SessionRecords } from "./session-records.js";
import type { TranscriptEntry, Transcripts } from "./transcript.js";

/** Wirebot's MCP server, as sessions reach it: each session holds its own bearer token. */
export interface ToolAccess {
  readonly url: string;
  /**
   * Let a token speak for a session, which settles once the agent has opened
   * it. In bot mode it has the tool that writes to the chats of `sendsIn`, a
   * connector, too.
   */
  grant(token: string, session: Promise<LiveSession>, sendsIn?: string): void;
  revoke(token: string): void;
}

export interface OpenRequest extends SessionOrigin {
  /** Option values for this session, by option id or category, over the user's defaults. */
  readonly options?: OptionValues;
  /** What a new one starts with over the user's defaults, by option id; its agent leaves out what it no longer offers. */
  readonly starting?: Readonly<Record<string, OptionValue>>;
  /** A guest's message: nothing said in its session is kept. */
  readonly guest?: boolean;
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
  readonly workspace: string;
  readonly outboundDirectory: string;
  readonly container: boolean;
  readonly logger: Logger;
}

interface Grant {
  readonly token: string;
  readonly botMode: boolean;
  bind(session: LiveSession): void;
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
  readonly #live = new Map<string, LiveSession>();
  /** Opens and closes each session in turn: an agent may refuse to open one that closes. */
  readonly #turns = new KeyedSerialQueue();
  /** Sessions closed before any message reached them: their agents have nothing to resume. */
  readonly #unused = new Set<string>();
  /** Hears of each reply as it goes on the chat's record: what it writes is kept with it, or neither is. */
  public whileKept: ReplyListener | undefined;

  public constructor(options: SessionsOptions) {
    this.#options = options;
    setInterval(() => this.closeQuiet(), 60_000).unref();
  }

  /** The session, once the agent has it open; undefined when it is not open, or did not open. */
  public async find(ref: SessionRef): Promise<LiveSession | undefined> {
    const key = sessionKey(ref);
    return await this.#turns.run(key, async () => this.#live.get(key));
  }

  /** Whether the session is the one open under its id, and not on its way to close. */
  public keeps(session: LiveSession): boolean {
    return this.#live.get(sessionKey(session.ref)) === session;
  }

  public all(): readonly LiveSession[] {
    return [...this.#live.values()];
  }

  /** The chat's open sessions: its own, a scheduled run's. */
  public of(conversationKey: string): readonly LiveSession[] {
    return this.all().filter((session) => session.origin.conversationKey === conversationKey);
  }

  public async create(agentId: string, request: OpenRequest): Promise<LiveSession> {
    const agent = this.#options.agents.get(agentId);
    const grant = this.grant(request, this.isBotMode(request));
    try {
      const defaults =
        this.#options.settings().agentOptions[this.#options.agents.providerOf(agentId)];
      // Named first too, since a model decides what the others can be.
      const starting = { ...request.starting, ...defaults, ...request.starting };
      await this.#options.agents.share(agentId);
      const { context, params, settings, given } = await this.opening(
        agent,
        request,
        grant,
        Object.entries(starting),
      );
      const response = await context.request("session/new", params);
      const session = this.register(agent, response.sessionId, request, grant);
      // Whatever fails from here on, as the record on a full disk, leaves no session of no chat open.
      try {
        session.settings = settings;
        if (grant.botMode) this.#options.records.noteBotMode(session.ref);
        opened(session, response);
        session.titled = false;
        session.unused = true;
        if (given !== undefined) this.instructed(session, given);
        await this.applyOptions(session, request.options ?? {});
      } catch (error) {
        await this.discard(session);
        throw error;
      }
      return session;
    } catch (error) {
      this.#options.tools.revoke(grant.token);
      throw error;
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

  /**
   * The session, open on its agent, with the options it last had and on the
   * settings as they are: one opened on others is opened anew, unless that
   * would end something.
   */
  public async resume(ref: SessionRef, request: OpenRequest): Promise<LiveSession> {
    const key = sessionKey(ref);
    this.#live.get(key)?.touch();
    return await this.#turns.run(key, async () => {
      const known = this.#live.get(key);
      // A run's session the chat goes on in may ask now; one that may ask goes on so.
      const wanted = request.unattended === true ? (known?.origin ?? request) : request;
      if (known !== undefined) {
        const { settings } = await this.opening(known.agent, wanted, known);
        if (this.keeps(known)) {
          if (settings === known.settings || !known.free) return known;
          // An agent takes other MCP servers, and drops the ones gone, only as it opens a session.
          this.forget(known);
          await this.close(known);
        }
      }
      if (this.#unused.has(key)) throw sessionNotFound(ref.sessionId);
      return await this.open(ref, wanted);
    });
  }

  /** End a session for good: a guest's message's, or one that could not start its work. */
  public async discard(session: LiveSession): Promise<void> {
    this.forget(session);
    const { sessionId } = session.ref;
    await this.quietly(sessionId, async () => await session.agent.discard(sessionId));
    this.#options.records.forget(session.ref);
  }

  /**
   * Set options by id or category ("model", "thought_level"). An option the
   * agent does not have is skipped; a value it does not offer, it refuses.
   */
  public async applyOptions(session: LiveSession, values: OptionValues): Promise<void> {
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

  /** The options a session last had, for a new one in its place. */
  public optionsOf(ref: SessionRef): Readonly<Record<string, OptionValue>> {
    return Object.fromEntries(this.#options.records.options(ref));
  }

  /**
   * Give a session the options on record of one of its provider's, its own or
   * another's. Each is compared as it is by then: a new model can take the
   * effort with it.
   */
  public async takeOptions(session: LiveSession, from: SessionRef): Promise<void> {
    for (const [id, value] of this.#options.records.options(from)) {
      if (findOption(session.configOptions, id)?.currentValue === value) continue;
      await this.applyOptions(session, { [id]: value });
    }
  }

  /**
   * The options of a session that is not open as it will have them once it is:
   * an agent asked of one may tell the values new ones start with.
   */
  public recorded(
    ref: SessionRef,
    options: readonly SessionConfigOption[],
  ): readonly SessionConfigOption[] {
    const values = this.optionsOf(ref);
    return options.map((option) =>
      option.configId in values
        ? ({ ...option, currentValue: values[option.configId] } as SessionConfigOption)
        : option,
    );
  }

  /**
   * The instructions of Wirebot and the user, when they are not the ones the
   * session was given: they have changed since, or the agent takes none as it
   * opens a session.
   */
  public async newInstructions(session: LiveSession): Promise<string | undefined> {
    const text = await this.instructions(session.agent, session.origin, session.botMode);
    return this.#options.records.hasInstructions(session.ref, text) ? undefined : text;
  }

  /**
   * Whether a session is in bot mode. It keeps the mode it began in, as its
   * system prompt tells of it; a new one takes that of the settings, where
   * people read its chat. What a scheduled run, a hidden task or a guest's
   * message comes to goes out by itself.
   */
  public isBotMode(origin: SessionOrigin, ref?: SessionRef): boolean {
    if (ref !== undefined) return this.#options.records.isBotMode(ref);
    return (
      this.#options.settings().communicationMode === "bot" &&
      origin.unattended !== true &&
      this.#options.chatIds(origin) !== undefined
    );
  }

  /** The session was given these instructions. */
  public instructed(session: LiveSession, text: string): void {
    this.#options.records.noteInstructions(session, text);
  }

  /** Open a session the agent keeps, on the settings as they are. */
  private async open(ref: SessionRef, request: OpenRequest): Promise<LiveSession> {
    const agent = this.#options.agents.get(ref.agent);
    const grant = this.grant(request, this.isBotMode(request, ref));
    const session = this.register(agent, ref.sessionId, request, grant);
    try {
      await this.#options.agents.share(ref.agent);
      const options = this.#options.records.options(ref);
      const opening = await this.opening(agent, request, grant, options);
      const { sessionId } = ref;
      opened(
        session,
        await opening.context.request("session/resume", { sessionId, ...opening.params }),
      );
      session.settings = opening.settings;
      return session;
    } catch (error) {
      this.forget(session);
      throw error;
    }
  }

  private register(
    agent: AcpAgent,
    sessionId: string,
    request: OpenRequest,
    grant: Grant,
  ): LiveSession {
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
      request,
      grant.token,
      {
        agentName: agent.name,
        workspace: this.#options.workspace,
        outboundDirectory: this.#options.outboundDirectory,
        botMode: grant.botMode,
        logger: this.#options.logger,
      },
      {
        accepted: (said, invocation) => keeping(() => record(invocation, said)),
        sent: ({ text, files }, invocation) =>
          keeping(() => record(invocation, { role: "agent", text, ...named(files) })),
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
            this.whileKept?.(session, reply, invocation);
          });
        },
        configured: () => {
          if (!session.lent) keeping(() => this.#options.records.noteOptions(session));
        },
        // Let go now, as after a quiet while: its next use resumes it.
        ended: () => void this.letGo(session),
      },
      (asked, options) => this.#options.agents.ownCheckAnswer(agent.id, options, asked),
    );
    grant.bind(session);
    this.#live.set(sessionKey(session.ref), session);
    return session;
  }

  /**
   * Close the sessions that have been quiet long enough, with nothing that
   * closing would end; their agents keep them, to resume.
   */
  private closeQuiet(): void {
    for (const session of this.all()) {
      if (session.free && session.quietFor >= quietCloseMs) void this.letGo(session);
    }
  }

  /**
   * Close a session with all it runs, the background included; its next use
   * resumes it. One let go already is left alone: the chat may have it open
   * again by now.
   */
  public async letGo(session: LiveSession): Promise<void> {
    if (!this.forget(session)) return;
    await this.#turns.run(sessionKey(session.ref), async () => await this.close(session));
  }

  private async close({ agent, ref, unused }: LiveSession): Promise<void> {
    if (unused) this.#unused.add(sessionKey(ref));
    await this.quietly(ref.sessionId, async () => await agent.close(ref.sessionId));
  }

  /** Ask the agent to close or delete a session; it may have done so itself. */
  private async quietly(sessionId: string, ending: () => Promise<void>): Promise<void> {
    await ending().catch((error: unknown) => {
      this.#options.logger.debug("Could not close a session", { session: sessionId, error });
    });
  }

  /** Stop keeping a session; false when it was not kept. */
  private forget(session: LiveSession): boolean {
    if (!this.keeps(session)) return false;
    this.#live.delete(sessionKey(session.ref));
    this.#options.tools.revoke(session.token);
    session.unlisten();
    return true;
  }

  /**
   * A token to Wirebot's tools for a session about to open. It is granted
   * first, since an agent may connect to its MCP servers while it opens one.
   */
  private grant({ connector }: OpenRequest, botMode: boolean): Grant {
    const token = crypto.randomUUID();
    const session = Promise.withResolvers<LiveSession>();
    this.#options.tools.grant(token, session.promise, botMode ? connector : undefined);
    return { token, botMode, bind: session.resolve };
  }

  /** Wirebot's part of a session's system prompt, with the user's shared instructions. */
  private async instructions(
    agent: AcpAgent,
    origin: SessionOrigin,
    botMode: boolean,
  ): Promise<string> {
    return sessionInstructions({
      botMode,
      connector: origin.connector,
      chatIds: this.#options.chatIds(origin),
      agentName: agent.name,
      remoteClient: this.#options.settings().remoteClientContext,
      container: this.#options.container,
      readOnly: this.#options.agents.isReadOnly(agent.id),
      shared: await this.#options.agents.sharedInstructions(),
    });
  }

  /**
   * What opening a session sends, new or resumed, with option values where the
   * agent takes them; `settings` tells the part of it that a session must be
   * opened anew to change, and `given` the instructions, where it takes those.
   */
  private async opening(
    agent: AcpAgent,
    request: OpenRequest,
    { token, botMode }: Pick<Grant, "token" | "botMode">,
    options: readonly (readonly [string, OptionValue])[] = [],
  ) {
    const [context, capabilities] = await Promise.all([agent.context(), agent.capabilities()]);
    const meta = this.#options.agents.profile(agent.id).sessionMeta?.(request.unattended === true);
    const instructions = await this.instructions(agent, request, botMode);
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
      context,
      settings: JSON.stringify([mcpServers, meta]),
      given: capabilities.systemPrompt == null ? undefined : instructions,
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
        ...initialOptions(capabilities, options),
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
  const { at, text, unsent, files, did, ended, failure } = reply;
  const said = text.length > 0 || files.length > 0;
  if (!said && did === undefined && failure === undefined) return undefined;
  return {
    at,
    role: "agent",
    text,
    ...(unsent ? { unsent } : {}),
    ...named(files),
    ...(did === undefined ? {} : { did }),
    ...(ended === undefined ? {} : { ended }),
    ...(failure === undefined ? {} : { failure }),
  };
}

/** The files that went with words, where there were any. */
function named(files: readonly string[]): Pick<TranscriptEntry, "files"> {
  return files.length === 0 ? {} : { files };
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
