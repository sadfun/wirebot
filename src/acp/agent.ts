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
  type AvailableCommand,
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
import { withTimeout } from "../shared/async.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { truncate } from "../shared/text.js";
import { wirebotVersion } from "../shared/version.js";
import { known } from "./known.js";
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
  /** Settles with the reason once the process or its connection has ended, whichever first. */
  readonly ended: Promise<Error>;
  readonly learned: Learned;
}

/** What Wirebot learned on one connection; the next one starts from nothing. */
interface Learned {
  /** The sign-in state last learned; `unknown` once the agent would not tell. */
  auth: AuthStatusResponse | undefined;
}

/** What a session has, open or stored: the agent's options and commands. */
export interface SessionSetup {
  readonly configOptions: readonly SessionConfigOption[];
  readonly availableCommands: readonly AvailableCommand[];
}

const declined: CreateElicitationResponse = { action: "decline" };
const rejected: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
const authStatusWaitMs = 15_000;
const initializeTimeoutMs = 60_000;
/** Longer than the web app's minute between quota reads, so a page left open keeps it. */
const quotaSessionIdleMs = 3 * 60_000;

export interface AcpAgentOptions {
  /** The agent reads its account's quota only through an open session: one is held open for it. */
  readonly quotaThroughSession?: boolean;
  /** End the process once it has been without a session, and unasked, for this long. */
  readonly endsUnusedMs?: number;
}

export class AcpAgent {
  public readonly id: string;
  public readonly name: string;
  public readonly command: AgentCommand;
  readonly #logger: Logger;
  readonly #listeners = new Map<SessionId, SessionListener>();
  /** Subagents' sessions, by the listened session they work for. */
  readonly #parents = new Map<SessionId, SessionId>();
  /** Who waits for the agent's next published sign-in state, which the handler learns. */
  readonly #authUpdates = new Set<() => void>();
  #live: Promise<Live> | undefined;
  /** The last process's end, which a new one waits for so that it can resume its sessions. */
  #ended: Promise<void> = Promise.resolve();
  #requestElicitation: RequestElicitationHandler | undefined;
  readonly #stopping = new AbortController();
  readonly #quotaThroughSession: boolean;
  #quotaSession: Promise<{ readonly sessionId: SessionId }> | undefined;
  #quotaIdle: NodeJS.Timeout | undefined;
  readonly #endsUnusedMs: number | undefined;
  #unused: NodeJS.Timeout | undefined;

  public constructor(
    id: string,
    name: string,
    command: AgentCommand,
    logger: Logger,
    options: AcpAgentOptions = {},
  ) {
    this.id = id;
    this.name = name;
    this.command = command;
    this.#logger = logger;
    this.#endsUnusedMs = options.endsUnusedMs;
    this.#quotaThroughSession = options.quotaThroughSession === true;
  }

  /** Aborts when Wirebot stops the agent for good: work of its own, as a sign-in, ends with it. */
  public get stopped(): AbortSignal {
    return this.#stopping.signal;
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
   * One that never tells is waited for once per connection.
   */
  public async authStatus(): Promise<AuthStatusResponse> {
    const live = this.live();
    const { initialize, connection, learned } = await live;
    if (initialize.capabilities?.auth?.status == null) return { state: "unknown" };
    const answer = await connection.agent.request("auth/status", {});
    if (answer.state !== "unknown") {
      learned.auth = answer;
      return answer;
    }
    if (learned.auth === undefined) await this.nextAuthUpdate(live);
    learned.auth ??= answer;
    return learned.auth;
  }

  /**
   * The sign-in state for a message on its way in: a signed-in agent stays
   * so until it says otherwise, so it is asked only while it is not.
   */
  public async knownAuthStatus(): Promise<AuthStatusResponse> {
    const { auth } = (await this.live()).learned;
    return auth?.state === "authenticated" ? auth : await this.authStatus();
  }

  /**
   * A sign-in went through, in the agent or outside its process. An agent may
   * answer from before it while it reads the account again, and publish what
   * it finds (Claude's adapter does): asking starts that read, and a stale
   * answer waits for its publication. Either way, and if the read fails, the
   * sign-in counts until the agent says otherwise.
   */
  public async signedIn(): Promise<AuthStatusResponse> {
    const live = this.live();
    // An agent that cannot start now reads the account when it next does.
    const started = await live.catch(() => undefined);
    if (started === undefined) return { state: "authenticated" };
    const { initialize, connection, learned } = started;
    if (initialize.capabilities?.auth?.status != null) {
      try {
        const before = learned.auth;
        const answer = await connection.agent.request("auth/status", {});
        if (answer.state === "authenticated") learned.auth = answer;
        // A stale answer: wait for what the agent publishes, unless it has since the question.
        else if (learned.auth === before && before?.state !== "authenticated") {
          await this.nextAuthUpdate(live);
        }
      } catch {
        // The account could not be read (the process may have ended): the sign-in stands.
      }
    }
    if (learned.auth?.state !== "authenticated") learned.auth = { state: "authenticated" };
    return learned.auth;
  }

  public async logout(): Promise<void> {
    const { connection, learned } = await this.live();
    await connection.agent.request("auth/logout", {});
    learned.auth = { state: "unauthenticated" };
  }

  /**
   * What a new session starts with (model, effort, mode…), or what a stored
   * one has, as resuming it would give it, without resuming it.
   */
  public async sessionSetup(sessionId?: SessionId): Promise<SessionSetup> {
    if ((await this.capabilities()).options == null) {
      return { configOptions: [], availableCommands: [] };
    }
    const response = await (await this.context()).request("session/options", {
      cwd: this.command.cwd,
      ...(sessionId === undefined ? {} : { sessionId }),
    });
    return {
      configOptions: response.configOptions ?? [],
      availableCommands: response.availableCommands ?? [],
    };
  }

  /** How much of its plan the account has used; nothing from an agent that cannot tell. */
  public async quota(): Promise<readonly QuotaPool[]> {
    if ((await this.initialize()).capabilities?.quota == null) return [];
    const failure = await this.holdForQuota().then(
      () => undefined,
      (error: unknown) => error,
    );
    const { pools } = await (await this.context()).request("quota/status", {});
    // What it read before still stands; with nothing read, why there is nothing.
    if (pools.length === 0 && failure !== undefined) throw failure;
    return pools;
  }

  /**
   * Keep an empty session open for an agent that reads its quota only through
   * one, until nobody has asked for a while: Claude's has no quota to tell
   * before its first session, and no newer one once its last has closed.
   */
  private async holdForQuota(): Promise<void> {
    if (!this.#quotaThroughSession) return;
    const context = await this.context();
    this.#quotaSession ??= context.request("session/new", {
      cwd: this.command.cwd,
      mcpServers: [],
    });
    const held = this.#quotaSession;
    clearTimeout(this.#quotaIdle);
    this.#quotaIdle = setTimeout(() => {
      this.#quotaSession = undefined;
      void held.then(async ({ sessionId }) => await this.discard(sessionId)).catch(() => undefined);
    }, quotaSessionIdleMs).unref();
    await held.catch((error: unknown) => {
      // The next ask tries again.
      if (this.#quotaSession === held) this.#quotaSession = undefined;
      throw error;
    });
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
      if (this.#listeners.get(sessionId) !== listener) return;
      this.#listeners.delete(sessionId);
      for (const [child, parent] of this.#parents) {
        if (parent === sessionId) this.#parents.delete(child);
      }
    };
  }

  /** Close a session; the agent keeps it, so it can be resumed. An agent not running holds none open. */
  public async close(sessionId: SessionId): Promise<void> {
    if (this.#live === undefined) return;
    await (await this.context()).request("session/close", { sessionId });
  }

  /** End a session for good: deleted with its history, by the agent started again if need be, or else closed. */
  public async discard(sessionId: SessionId): Promise<void> {
    if ((await this.capabilities()).delete == null) return await this.close(sessionId);
    await (await this.context()).request("session/delete", { sessionId });
  }

  /** Route elicitations scoped to our own requests while `operation` runs. */
  public async withRequestElicitations<T>(
    handler: RequestElicitationHandler,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (this.#requestElicitation !== undefined) {
      throw new BridgeError(`${this.name} is already waiting on a sign-in.`);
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
    // The one before may still be ending.
    if (live === undefined) return await this.#ended;
    const { aborted, reason } = this.stopped;
    this.dropConnection(aborted ? reason : new Error(`${this.name} was stopped.`));
    this.#ended = live.then(
      async ({ child }) => await endProcess(child),
      () => undefined,
    );
    await this.#ended;
  }

  public async stop(): Promise<void> {
    this.#stopping.abort(new BridgeError("Wirebot is stopping.", "STOPPED"));
    await this.restart();
  }

  private live(): Promise<Live> {
    if (this.stopped.aborted) return Promise.reject(this.stopped.reason);
    this.endOnceUnused();
    if (this.#live !== undefined) return this.#live;
    const starting = this.start();
    this.#live = starting;
    void starting.then(
      async (live) => this.lost(starting, live, await live.ended),
      () => {
        if (this.#live === starting) this.#live = undefined;
      },
    );
    return starting;
  }

  /** Whatever is asked of the agent goes through `live`, which puts its end off. */
  private endOnceUnused(): void {
    if (this.#endsUnusedMs === undefined) return;
    clearTimeout(this.#unused);
    this.#unused = setTimeout(() => {
      if (this.#listeners.size > 0) this.endOnceUnused();
      else void this.restart();
    }, this.#endsUnusedMs);
    this.#unused.unref();
  }

  private async start(): Promise<Live> {
    await this.#ended;
    let lastLine = "";
    const child = startProcess(this.command, (line) => {
      lastLine = line;
      this.#logger.debug("Agent output", { agent: this.id, line });
    });
    const exited = new Promise<Error>((resolve) => {
      child.once("error", resolve);
      child.once("exit", (code, signal) => {
        resolve(new Error(`${this.name} exited (${signal ?? `code ${code}`}).`));
      });
    });
    if (child.stdin === null || child.stdout === null) {
      throw new BridgeError(`${this.name} could not be started.`);
    }
    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    const learned: Learned = { auth: undefined };
    const connection = this.app(learned).connect(stream);
    // Either end is the end of both: a connection without its process, or the other way round, is useless.
    const ended = Promise.race([
      exited,
      connection.closed.then(() => new Error(`${this.name} closed its connection.`)),
    ]);
    try {
      // An adapter that never answers would hold every caller, and a restart, forever.
      const initialize = await withTimeout(
        Promise.race([
          connection.agent.request("initialize", {
            protocolVersion: 2,
            info: { name: "wirebot", title: "Wirebot", version: wirebotVersion },
            capabilities: { elicitation: { form: {}, url: {} }, auth: { terminal: {} } },
          }),
          ended.then((error) => Promise.reject(error)),
        ]),
        initializeTimeoutMs,
        "It did not answer.",
      );
      this.#logger.info("Agent connected", {
        agent: this.id,
        adapter: `${initialize.info?.name ?? "unknown"} ${initialize.info?.version ?? ""}`.trim(),
      });
      return { connection, initialize, child, ended, learned };
    } catch (error) {
      await endProcess(child);
      // One that ended by itself may have said why.
      const said = child.exitCode === null ? "" : ` ${truncate(lastLine, 300)}`;
      throw new BridgeError(
        `${this.name} did not start: ${errorMessage(error)}${said}`.trimEnd(),
        "AGENT_START_FAILED",
        {
          cause: error,
        },
      );
    }
  }

  /**
   * Settles when the agent next publishes a sign-in state on `live` (which the
   * handler learns), when that connection drops, or when it has not in time; at
   * once if it has dropped already. Waiting may start once an answer is read:
   * the SDK handles one message at a time, so a publication before it was
   * learned already.
   */
  private nextAuthUpdate(live: Promise<Live>): Promise<void> {
    if (this.#live !== live) return Promise.resolve();
    return new Promise((resolve) => {
      const settle = (): void => {
        clearTimeout(timer);
        this.#authUpdates.delete(settle);
        resolve();
      };
      const timer = setTimeout(settle, authStatusWaitMs);
      this.#authUpdates.add(settle);
    });
  }

  private app(learned: Learned) {
    return client({ name: "wirebot" })
      .onNotification("session/update", ({ params }) => {
        const { sessionId, update } = params;
        // A subagent's own updates are its work, not the reply's; its requests go to the chat.
        const event = known(update, "sessionUpdate");
        const parent = this.#parents.get(sessionId) ?? sessionId;
        if (event.sessionUpdate === "subagent_update" && this.#listeners.has(parent)) {
          this.#parents.set(event.sessionId, parent);
        }
        this.#listeners.get(sessionId)?.update(update);
      })
      .onNotification("auth/status_update", ({ params }) => {
        // An inconclusive read says nothing: what was learned stands, and a reader waits on.
        if (params.state === "unknown") return;
        learned.auth = params;
        for (const settle of [...this.#authUpdates]) settle();
      })
      .onRequest("session/request_permission", async ({ params, signal }) => {
        const listener = this.answering(params.sessionId);
        return listener === undefined ? rejected : await listener.permission(params, signal);
      })
      .onRequest("elicitation/create", async ({ params, signal }) => {
        if ("sessionId" in params && typeof params.sessionId === "string") {
          const listener = this.answering(params.sessionId);
          return listener === undefined ? declined : await listener.elicitation(params, signal);
        }
        return (await this.#requestElicitation?.(params, signal)) ?? declined;
      });
  }

  /** Who answers a session's requests: its listener, or a subagent's parent's. */
  private answering(sessionId: SessionId): SessionListener | undefined {
    const parent = this.#parents.get(sessionId);
    return (
      this.#listeners.get(sessionId) ??
      (parent === undefined ? undefined : this.#listeners.get(parent))
    );
  }

  /** The process ended on its own. One a restart let go has had its sessions dropped already. */
  private lost(live: Promise<Live>, { connection, child }: Live, error: Error): void {
    connection.close(error);
    if (this.#live !== live) return;
    this.#ended = endProcess(child);
    this.dropConnection(error);
    this.#logger.warn("Agent process ended", { agent: this.id, error: error.message });
  }

  /** Leave the connection: its sessions must be resumed on the next one, so their owners hear why. */
  private dropConnection(error: Error): void {
    this.#live = undefined;
    // It went with the connection.
    clearTimeout(this.#quotaIdle);
    this.#quotaSession = undefined;
    // Nothing more is published on it.
    for (const settle of [...this.#authUpdates]) settle();
    for (const listener of [...this.#listeners.values()]) listener.disconnected(error);
  }
}
