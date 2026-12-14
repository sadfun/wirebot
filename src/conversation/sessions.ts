/**
 * Opens agent sessions for chats: with Wirebot's tools and the user's MCP
 * servers, Wirebot's part of the system prompt, and the user's starting
 * values for the agent's options. Keeps the open ones until they have been
 * quiet for a while, with nothing in the background, or their agent's
 * process ends, and records what is said in them in the chat's transcript. A
 * session it no longer keeps is resumed on its next use.
 */
import type {
  AvailableCommand,
  InitialSessionConfigOption,
  McpServer,
  SessionCapabilities,
  SessionConfigOption,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { AcpAgent } from "../acp/agent.js";
import { isInvalidParams } from "../acp/errors.js";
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
import { BridgeError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { sessionInstructions } from "./context.js";
import type { Invocation } from "./invocation.js";
import { LiveSession, type SessionRef, sessionKey } from "./session.js";
import type { Transcripts } from "./transcript.js";

/** Whom a grant to Wirebot's tools speaks for. */
export interface ToolTarget {
  /** The session, once the agent has opened it. */
  readonly session: Promise<LiveSession>;
  /** A consulted model reads the chat but acts on nothing. */
  readonly consultation: boolean;
}

/** Wirebot's MCP server, as sessions reach it: each session holds its own bearer token. */
export interface ToolAccess {
  readonly url: string;
  grant(token: string, target: ToolTarget): void;
  revoke(token: string): void;
}

export interface OpenRequest {
  readonly conversationKey: string;
  readonly connector: string;
  /** More system prompt, such as a scheduled run's contract. */
  readonly instructions?: string | undefined;
  /** The agent the chat was with before this one. */
  readonly handoff?: string | undefined;
  /** Option values for this session, by option id or category, over the user's defaults. */
  readonly options?: OptionValues;
  readonly consultation?: boolean;
  /** A guest's message: nothing said in its session is kept. */
  readonly guest?: boolean;
}

type OptionValues = Readonly<Record<string, OptionValue | undefined>>;

export interface SessionsOptions {
  readonly agents: Agents;
  readonly tools: ToolAccess;
  readonly transcripts: Transcripts;
  readonly settings: () => WirebotSettings;
  readonly workspace: string;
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
  /** Settles once the agent has the session open. */
  opened: Promise<void>;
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
  /**
   * Since when each chat's sessions let go were quiet: a chat stays as used as
   * they were. Kept as long as a quiet session is: past that the chat is quiet anyway.
   */
  readonly #letGo = new Map<string, number>();

  public constructor(options: SessionsOptions) {
    this.#options = options;
  }

  /** The session, once the agent has it open; undefined when it is not open, or did not open. */
  public async find(ref: SessionRef): Promise<LiveSession | undefined> {
    const entry = this.#live.get(sessionKey(ref));
    if (entry === undefined) return undefined;
    await entry.opened.catch(() => undefined);
    return this.#live.get(sessionKey(ref)) === entry ? entry.session : undefined;
  }

  public all(): readonly LiveSession[] {
    return [...this.#live.values()].map((entry) => entry.session);
  }

  /** How long the chat has had nothing sent and nothing running in any session; zero while it works. */
  public quietFor(conversationKey: string): number {
    const now = Date.now();
    const letGo = this.#letGo.get(conversationKey);
    return Math.min(
      letGo === undefined ? Number.POSITIVE_INFINITY : now - letGo,
      ...this.all()
        .filter((session) => session.origin.conversationKey === conversationKey)
        .map((session) => session.quietFor),
    );
  }

  public async create(agentId: string, request: OpenRequest): Promise<LiveSession> {
    const agent = this.#options.agents.get(agentId);
    const [, context, capabilities] = await Promise.all([
      this.#options.agents.share(agentId),
      agent.context(),
      agent.capabilities(),
    ]);
    const grant = this.grant(request);
    const starting = this.#options.settings().agentOptions[agent.id] ?? {};
    const response = await context
      .request("session/new", {
        ...this.params(capabilities, agent, request, grant.token),
        ...(capabilities.options == null ? {} : { configOptions: initialOptions(starting) }),
      })
      .catch((error: unknown) => {
        this.#options.tools.revoke(grant.token);
        throw error;
      });
    const { session } = this.register(agent, response.sessionId, request, grant);
    opened(session, response);
    session.titled = false;
    await this.applyOptions(session, request.options ?? {}).catch(async (error: unknown) => {
      await this.discard(session);
      throw error;
    });
    return session;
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
   * The session, open on its agent. It keeps the options it had: the agent
   * restores them.
   */
  public async resume(ref: SessionRef, request: OpenRequest): Promise<LiveSession> {
    const known = this.#live.get(sessionKey(ref));
    if (known !== undefined) {
      known.session.touch();
      await known.opened;
      return known.session;
    }
    const closing = this.#closing.get(sessionKey(ref));
    if (closing !== undefined) {
      await closing;
      return await this.resume(ref, request);
    }
    const agent = this.#options.agents.get(ref.agent);
    const grant = this.grant(request);
    const entry = this.register(agent, ref.sessionId, request, grant);
    entry.opened = (async () => {
      const [, context, capabilities] = await Promise.all([
        this.#options.agents.share(ref.agent),
        agent.context(),
        agent.capabilities(),
      ]);
      const response = await context.request("session/resume", {
        sessionId: ref.sessionId,
        ...this.params(capabilities, agent, request, grant.token),
      });
      opened(entry.session, response);
    })();
    try {
      await entry.opened;
      return entry.session;
    } catch (error) {
      this.forget(entry);
      throw error;
    }
  }

  /** End a session for good: a consultation or a guest's message. */
  public async discard(session: LiveSession): Promise<void> {
    const entry = this.#live.get(sessionKey(session.ref));
    if (entry?.session === session) this.forget(entry);
    await this.quietly(session, async () => await session.agent.discard(session.ref.sessionId));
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

  private register(
    agent: AcpAgent,
    sessionId: string,
    request: OpenRequest,
    grant: Grant,
  ): LiveEntry {
    const transcripts = this.#options.transcripts;
    const record = (role: "user" | "agent", text: string, invocation: Invocation): void => {
      if (invocation.responder === undefined || request.guest === true) return;
      void transcripts
        .append(request.conversationKey, {
          at: new Date().toISOString(),
          role,
          agent: agent.id,
          ...modelOf(session.configOptions),
          session: sessionId,
          text,
        })
        .catch((error: unknown) =>
          this.#options.logger.warn("Could not record the chat", { error }),
        );
    };
    const session: LiveSession = new LiveSession(
      agent,
      sessionId,
      { conversationKey: request.conversationKey, connector: request.connector },
      {
        agentName: agent.name,
        workspace: this.#options.workspace,
        outboundDirectory: this.#options.outboundDirectory,
        logger: this.#options.logger,
      },
      {
        accepted: (text, invocation) => record("user", text, invocation),
        replied: (text, invocation) => record("agent", text, invocation),
        // Let go now, as after a quiet while: its next use resumes it.
        ended: () => void this.close(entry),
      },
    );
    grant.bind(session);
    const entry: LiveEntry = {
      session,
      token: grant.token,
      opened: Promise.resolve(),
      unlisten: agent.listen(sessionId, session),
      quiet: undefined,
    };
    this.#live.set(sessionKey(session.ref), entry);
    this.closeWhenQuiet(entry, quietCloseMs);
    return entry;
  }

  /**
   * Close the session once it has been quiet long enough, and runs nothing in
   * the background; its agent keeps it, to resume.
   */
  private closeWhenQuiet(entry: LiveEntry, delayMs: number): void {
    const { session } = entry;
    entry.quiet = setTimeout(() => {
      const left = session.background ? quietCloseMs : quietCloseMs - session.quietFor;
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
    const key = sessionKey(session.ref);
    const closing = this.quietly(
      session,
      async () => await session.agent.close(session.ref.sessionId),
    );
    this.#closing.set(key, closing);
    await closing;
    if (this.#closing.get(key) === closing) this.#closing.delete(key);
  }

  /** Ask the agent to close or delete a session; it may have done so itself. */
  private async quietly(session: LiveSession, ending: () => Promise<void>): Promise<void> {
    await ending().catch((error: unknown) => {
      this.#options.logger.debug("Could not close a session", {
        session: session.ref.sessionId,
        error,
      });
    });
  }

  /** Stop keeping a session; false when it was not kept under this entry. */
  private forget(entry: LiveEntry): boolean {
    const { session } = entry;
    if (this.#live.get(sessionKey(session.ref)) !== entry) return false;
    this.#live.delete(sessionKey(session.ref));
    this.letGo(session);
    this.#options.tools.revoke(entry.token);
    entry.unlisten();
    clearTimeout(entry.quiet);
    return true;
  }

  private letGo(session: LiveSession): void {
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
  private grant(request: OpenRequest): Grant {
    const token = crypto.randomUUID();
    const session = Promise.withResolvers<LiveSession>();
    this.#options.tools.grant(token, {
      session: session.promise,
      consultation: request.consultation === true,
    });
    return { token, bind: session.resolve };
  }

  /** What opening a session sends, new or resumed. */
  private params(
    capabilities: SessionCapabilities,
    agent: Readonly<{ id: string; name: string }>,
    request: OpenRequest,
    token: string,
  ) {
    const settings = this.#options.settings();
    const meta = this.#options.agents.profile(agent.id).sessionMeta;
    const instructions = [
      sessionInstructions({
        connector: request.connector,
        agentName: agent.name,
        remoteClient: settings.remoteClientContext,
        container: this.#options.container,
        handoff: request.handoff,
      }),
      request.instructions,
    ]
      .filter((part): part is string => part !== undefined && part.length > 0)
      .join("\n\n");
    const wirebot: McpServer = {
      type: "http",
      name: "wirebot",
      url: this.#options.tools.url,
      headers: [{ name: "Authorization", value: bearer(token) }],
    };
    const shared = request.consultation === true ? [] : settings.mcpServers;
    return {
      cwd: this.#options.workspace,
      mcpServers: [wirebot, ...shared].filter((server) => supportsMcp(capabilities, server)),
      ...(meta === undefined ? {} : { _meta: meta }),
      ...(capabilities.systemPrompt == null || instructions.length === 0
        ? {}
        : {
            systemPrompt: {
              mode: "append",
              content: [{ type: "text" as const, text: instructions }],
            },
          }),
    };
  }
}

/** Options and commands as the agent opened the session with them: none when it names none. */
function opened(session: LiveSession, response: Opened): void {
  session.configOptions = response.configOptions ?? [];
  session.availableCommands = response.availableCommands ?? [];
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

function initialOptions(
  values: Readonly<Record<string, OptionValue>>,
): InitialSessionConfigOption[] {
  return Object.entries(values).map(([configId, value]) => ({ configId, ...configValue(value) }));
}

/** The model a session's options name, as the chat's record keeps it. */
export function modelOf(options: readonly SessionConfigOption[]): { readonly model?: string } {
  const model = findOption(options, "model");
  return model === undefined ? {} : { model: valueName(model, model.currentValue) };
}
