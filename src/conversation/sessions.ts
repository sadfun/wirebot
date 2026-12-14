/**
 * Opens agent sessions for chats: with Wirebot's tools and the user's MCP
 * servers, Wirebot's part of the system prompt, and the user's starting
 * values for the agent's options. Keeps the open ones, and records what is
 * said in them in the chat's transcript.
 */
import type {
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
  readonly unlisten: () => void;
}

export class Sessions {
  readonly #options: SessionsOptions;
  readonly #live = new Map<string, LiveEntry>();

  public constructor(options: SessionsOptions) {
    this.#options = options;
  }

  public find(ref: SessionRef): LiveSession | undefined {
    return this.#live.get(sessionKey(ref))?.session;
  }

  public all(): readonly LiveSession[] {
    return [...this.#live.values()].map((entry) => entry.session);
  }

  public async create(agentId: string, request: OpenRequest): Promise<LiveSession> {
    const agent = this.#options.agents.get(agentId);
    const [, context] = await Promise.all([this.#options.agents.share(agentId), agent.context()]);
    const grant = this.grant(request);
    const starting = this.#options.settings().agentOptions[agent.id] ?? {};
    const response = await context
      .request("session/new", {
        ...(await this.params(agent, request, grant.token)),
        ...((await agent.capabilities()).options == null
          ? {}
          : { configOptions: initialOptions(starting) }),
      })
      .catch((error: unknown) => {
        this.#options.tools.revoke(grant.token);
        throw error;
      });
    const { session } = this.register(agent, response.sessionId, request, grant);
    // `session/new` opened it on the current connection.
    await session.ensureOpen(async () => undefined);
    session.configOptions = response.configOptions ?? [];
    session.availableCommands = response.availableCommands ?? [];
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
   * The session, open on its agent's current connection. It keeps the
   * options it had: the agent restores them.
   */
  public async resume(ref: SessionRef, request: OpenRequest): Promise<LiveSession> {
    const agent = this.#options.agents.get(ref.agent);
    const known = this.#live.get(sessionKey(ref));
    const entry = known ?? this.register(agent, ref.sessionId, request, this.grant(request));
    const { session } = entry;
    try {
      await session.ensureOpen(async () => {
        const response = await (await agent.context()).request("session/resume", {
          sessionId: ref.sessionId,
          ...(await this.params(agent, request, entry.token)),
        });
        session.configOptions = response.configOptions ?? session.configOptions;
        session.availableCommands = response.availableCommands ?? session.availableCommands;
      });
      return session;
    } catch (error) {
      if (known === undefined) this.forget(entry);
      throw error;
    }
  }

  /** Close a session no chat uses now; its agent keeps it, so it can be resumed. */
  public async close(session: LiveSession): Promise<void> {
    await this.end(session, async () => await session.agent.close(session.ref.sessionId));
  }

  /** End a session for good: a consultation or a guest's message. */
  public async discard(session: LiveSession): Promise<void> {
    await this.end(session, async () => await session.agent.discard(session.ref.sessionId));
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
      if (invocation.responder === undefined) return;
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
      },
    );
    grant.bind(session);
    const entry = { session, token: grant.token, unlisten: agent.listen(sessionId, session) };
    this.#live.set(sessionKey(session.ref), entry);
    return entry;
  }

  private async end(session: LiveSession, ending: () => Promise<void>): Promise<void> {
    const entry = this.#live.get(sessionKey(session.ref));
    if (entry !== undefined) this.forget(entry);
    await ending().catch((error: unknown) => {
      this.#options.logger.debug("Could not close a session", {
        session: session.ref.sessionId,
        error,
      });
    });
  }

  private forget(entry: LiveEntry): void {
    this.#live.delete(sessionKey(entry.session.ref));
    this.#options.tools.revoke(entry.token);
    entry.unlisten();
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
  private async params(agent: AcpAgent, request: OpenRequest, token: string) {
    const settings = this.#options.settings();
    const capabilities = await agent.capabilities();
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

function modelOf(options: readonly SessionConfigOption[]): { readonly model?: string } {
  const model = findOption(options, "model");
  return model === undefined ? {} : { model: valueName(model, model.currentValue) };
}
