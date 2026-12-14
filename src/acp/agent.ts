/**
 * One ACP agent process and its connection. Wirebot is the client: it starts
 * the agent's adapter on first use, initializes ACP v2, and routes the
 * agent's session traffic to whoever opened each session. Everything about
 * sessions, models, turns, approvals and sign-in is the agent's; this class
 * only carries it.
 */
import type { ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  type AuthStatusResponse,
  type ClientConnection,
  type ClientContext,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  client,
  type InitializeResponse,
  ndJsonStream,
  type QuotaPool,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionCapabilities,
  type SessionConfigOption,
  type SessionId,
  type SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { wirebotVersion } from "../shared/version.js";
import { type AgentCommand, endProcess, startProcess } from "./process.js";

/** The owner of one session: receives its updates and answers its requests. */
export interface SessionListener {
  update(update: SessionUpdate): void;
  permission(
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse>;
  elicitation(
    request: CreateElicitationRequest,
    signal: AbortSignal,
  ): Promise<CreateElicitationResponse>;
  /** The agent's process ended; the session is resumed on its next use. */
  disconnected(error: Error): void;
}

/** Answers elicitations scoped to a request of ours, such as `auth/login`. */
type RequestElicitationHandler = (
  request: CreateElicitationRequest,
  signal: AbortSignal,
) => Promise<CreateElicitationResponse>;

interface Live {
  readonly connection: ClientConnection;
  readonly initialize: InitializeResponse;
  readonly child: ChildProcess;
}

const declined: CreateElicitationResponse = { action: "decline" };
const rejected: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
const authStatusWaitMs = 15_000;

export class AcpAgent {
  public readonly id: string;
  public readonly name: string;
  public readonly command: AgentCommand;
  readonly #logger: Logger;
  readonly #listeners = new Map<SessionId, SessionListener>();
  readonly #authUpdates = new Set<(status: AuthStatusResponse) => void>();
  /** The sign-in state last learned on this connection. */
  #auth: AuthStatusResponse | undefined;
  /** The options of a new session, read once per connection and sign-in. */
  #options: Promise<readonly SessionConfigOption[]> | undefined;
  #live: Promise<Live> | undefined;
  /** The last process's end, which a new one waits for so that it can resume its sessions. */
  #ended: Promise<void> = Promise.resolve();
  #requestElicitation: RequestElicitationHandler | undefined;
  #stopped = false;

  public constructor(id: string, name: string, command: AgentCommand, logger: Logger) {
    this.id = id;
    this.name = name;
    this.command = command;
    this.#logger = logger;
  }

  /** The agent's `initialize` answer: its capabilities and sign-in methods. */
  public async initialize(): Promise<InitializeResponse> {
    return (await this.live()).initialize;
  }

  /** What the agent can do with sessions. */
  public async capabilities(): Promise<SessionCapabilities> {
    return (await this.initialize()).capabilities?.session ?? {};
  }

  /**
   * Whether the agent is signed in, asked now. An agent that cannot tell yet
   * (it is still reading its account) answers `unknown` and publishes the
   * state when it knows: the last one learned stands in, or else the next.
   */
  public async authStatus(): Promise<AuthStatusResponse> {
    if ((await this.initialize()).capabilities?.auth?.status == null) return { state: "unknown" };
    const context = await this.context();
    // Listen first: the agent may publish before it answers.
    const next = this.nextAuthUpdate();
    try {
      const answer = await context.request("auth/status", {});
      if (answer.state === "unknown") return this.#auth ?? (await next.status) ?? answer;
      this.learned(answer);
      return answer;
    } finally {
      next.cancel();
    }
  }

  /**
   * The sign-in state for a message on its way in: a signed-in agent stays
   * so until it says otherwise, so it is asked only while it is not.
   */
  public async knownAuthStatus(): Promise<AuthStatusResponse> {
    return this.#auth?.state === "authenticated" ? this.#auth : await this.authStatus();
  }

  public async logout(): Promise<void> {
    await (await this.context()).request("auth/logout", {});
    this.learned({ state: "unauthenticated" });
  }

  /** The options a new session starts with (model, effort, mode…). */
  public async sessionOptions(): Promise<readonly SessionConfigOption[]> {
    this.#options ??= this.readOptions();
    const options = this.#options;
    try {
      return await options;
    } catch (error) {
      if (this.#options === options) this.#options = undefined;
      throw error;
    }
  }

  /** How much of its plan the account has used; nothing from an agent that cannot tell. */
  public async quota(): Promise<readonly QuotaPool[]> {
    if ((await this.initialize()).capabilities?.quota == null) return [];
    return (await (await this.context()).request("quota/status", {})).pools;
  }

  /** Name a session, where the agent keeps names. */
  public async setTitle(sessionId: SessionId, title: string): Promise<void> {
    if ((await this.capabilities()).title == null) return;
    await (await this.context()).request("session/set_title", { sessionId, title });
  }

  /** The connection to call the agent through; it starts the agent if needed. */
  public async context(): Promise<ClientContext> {
    return (await this.live()).connection.agent;
  }

  public listen(sessionId: SessionId, listener: SessionListener): () => void {
    this.#listeners.set(sessionId, listener);
    return () => {
      if (this.#listeners.get(sessionId) === listener) this.#listeners.delete(sessionId);
    };
  }

  /** Close a session; the agent keeps it, so it can be resumed. */
  public async close(sessionId: SessionId): Promise<void> {
    if (this.#live === undefined) return;
    await (await this.context()).request("session/close", { sessionId });
  }

  /** End a session for good: deleted with its history, or else closed. */
  public async discard(sessionId: SessionId): Promise<void> {
    if (this.#live === undefined) return;
    if ((await this.capabilities()).delete == null) return await this.close(sessionId);
    await (await this.context()).request("session/delete", { sessionId });
  }

  /** Route elicitations scoped to our own requests while `operation` runs. */
  public async withRequestElicitations<T>(
    handler: RequestElicitationHandler,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (this.#requestElicitation !== undefined) {
      throw new BridgeError(`${this.name} is already waiting on a sign-in.`, "LOGIN_IN_PROGRESS");
    }
    this.#requestElicitation = handler;
    try {
      return await operation();
    } finally {
      this.#requestElicitation = undefined;
    }
  }

  /** Stop the agent's process; the next use starts a fresh one. */
  public async restart(): Promise<void> {
    const live = this.#live;
    this.#live = undefined;
    this.forgetConnection();
    if (live === undefined) return;
    this.#ended = live.then(
      async ({ child }) => await endProcess(child),
      () => undefined,
    );
    await this.#ended;
  }

  public async stop(): Promise<void> {
    this.#stopped = true;
    await this.restart();
  }

  private live(): Promise<Live> {
    if (this.#stopped) return Promise.reject(new BridgeError("Wirebot is stopping.", "STOPPED"));
    this.#live ??= this.start().catch((error: unknown) => {
      this.#live = undefined;
      throw error;
    });
    return this.#live;
  }

  private async start(): Promise<Live> {
    await this.#ended;
    const child = startProcess(this.command, (line) =>
      this.#logger.debug("Agent output", { agent: this.id, line }),
    );
    const exited = new Promise<Error>((resolve) => {
      child.once("error", resolve);
      child.once("exit", (code, signal) => {
        resolve(new Error(`${this.name} exited (${signal ?? `code ${code}`}).`));
      });
    });
    if (child.stdin === null || child.stdout === null) {
      throw new BridgeError(`${this.name} could not be started.`, "AGENT_START_FAILED");
    }
    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    const connection = this.app().connect(stream);
    void exited.then((error) => this.lost(child, connection, error));
    try {
      const initialize = await Promise.race([
        connection.agent.request("initialize", {
          protocolVersion: 2,
          info: { name: "wirebot", title: "Wirebot", version: wirebotVersion },
          capabilities: { elicitation: { form: {}, url: {} }, auth: { terminal: {} } },
        }),
        exited.then((error) => Promise.reject(error)),
      ]);
      this.#logger.info("Agent connected", {
        agent: this.id,
        adapter: `${initialize.info?.name ?? "unknown"} ${initialize.info?.version ?? ""}`.trim(),
      });
      return { connection, initialize, child };
    } catch (error) {
      await endProcess(child);
      throw new BridgeError(
        `${this.name} did not start: ${errorMessage(error)}`,
        "AGENT_START_FAILED",
        {
          cause: error,
        },
      );
    }
  }

  private async readOptions(): Promise<readonly SessionConfigOption[]> {
    if ((await this.capabilities()).options == null) return [];
    const response = await (await this.context()).request("session/options", {
      cwd: this.command.cwd,
    });
    return response.configOptions ?? [];
  }

  /** A new sign-in state; the models on offer may differ under another one. */
  private learned(status: AuthStatusResponse): void {
    if (status.state === "unknown") return;
    if (this.#auth?.state !== status.state) this.#options = undefined;
    this.#auth = status;
  }

  /** The next sign-in state the agent publishes, if it does in time. */
  private nextAuthUpdate(): {
    readonly status: Promise<AuthStatusResponse | undefined>;
    readonly cancel: () => void;
  } {
    let settle: (status: AuthStatusResponse | undefined) => void = () => {};
    const status = new Promise<AuthStatusResponse | undefined>((resolve) => {
      const timer = setTimeout(() => settle(undefined), authStatusWaitMs);
      settle = (value) => {
        clearTimeout(timer);
        this.#authUpdates.delete(settle);
        resolve(value);
      };
    });
    this.#authUpdates.add(settle);
    return { status, cancel: () => settle(undefined) };
  }

  private app() {
    return client({ name: "wirebot" })
      .onNotification("session/update", ({ params }) => {
        this.#listeners.get(params.sessionId)?.update(params.update);
      })
      .onNotification("auth/status_update", ({ params }) => {
        this.learned(params);
        for (const listener of [...this.#authUpdates]) listener(params);
      })
      .onRequest("session/request_permission", async ({ params, signal }) => {
        const listener = this.#listeners.get(params.sessionId);
        return listener === undefined ? rejected : await listener.permission(params, signal);
      })
      .onRequest("elicitation/create", async ({ params, signal }) => {
        if ("sessionId" in params && typeof params.sessionId === "string") {
          const listener = this.#listeners.get(params.sessionId);
          return listener === undefined ? declined : await listener.elicitation(params, signal);
        }
        return (await this.#requestElicitation?.(params, signal)) ?? declined;
      });
  }

  /** What was learned on a connection that has ended. */
  private forgetConnection(): void {
    this.#auth = undefined;
    this.#options = undefined;
  }

  /** The process is gone: its sessions must be resumed, and their owners hear why. */
  private lost(child: ChildProcess, connection: ClientConnection, error: Error): void {
    connection.close(error);
    this.#ended = endProcess(child);
    this.forgetConnection();
    void this.#live?.then((live) => {
      if (live.child === child) this.#live = undefined;
    });
    if (!this.#stopped)
      this.#logger.warn("Agent process ended", { agent: this.id, error: error.message });
    for (const listener of this.#listeners.values()) listener.disconnected(error);
  }
}
