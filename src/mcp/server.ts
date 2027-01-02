/**
 * Wirebot's own MCP server, which every agent session gets as `wirebot`.
 * Each session calls it with its own bearer token, so a tool knows which chat
 * and session it acts for. The tools themselves belong to the modules that
 * own what they touch (conversations, scheduled runs).
 */
import {
  type AuthInfo,
  createMcpHandler,
  hostHeaderValidationResponse,
  type McpHttpHandler,
  McpServer,
  originValidationResponse,
} from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { LiveSession } from "../conversation/session.js";
import type { ToolAccess } from "../conversation/sessions.js";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { wirebotVersion } from "../shared/version.js";

export interface WirebotTool<Input extends z.ZodObject = z.ZodObject> {
  readonly name: string;
  readonly description: string;
  /** The server checks a call's input against it before `execute` sees it. */
  readonly inputSchema: Input;
  /**
   * The agent knows it from the start and calls it without asking anyone:
   * Claude looks up other tools only once it thinks of them, and Codex asks
   * the person before one that does not say it is harmless.
   */
  readonly atHand?: boolean;
  execute(input: z.infer<Input>, session: LiveSession): Promise<unknown>;
}

/** A tool whose `execute` reads its input as its schema types it. */
export function wirebotTool<Input extends z.ZodObject>(tool: WirebotTool<Input>): WirebotTool {
  return tool;
}

const atHand = {
  _meta: { "anthropic/alwaysLoad": true },
  annotations: { destructiveHint: false, openWorldHint: false },
};

/** What a tool answers when the agent's turn is over with it. Claude then ends the turn there; others read it. */
export class LastResult {
  public readonly text: string;

  public constructor(text: string) {
    this.text = text;
  }
}

interface Granted {
  /** Settles once the agent has opened it, which may be after the agent asked for its tools. */
  readonly session: Promise<LiveSession>;
  readonly sendsIn: string | undefined;
}

/** The longest is a task handed over: its text in any script, escaped as JSON. */
const maxRequestBytes = 1_024 * 1_024;

export class WirebotMcpServer implements ToolAccess {
  #server: ReturnType<typeof Bun.serve> | undefined;
  readonly #handler: McpHttpHandler;
  readonly #sessions = new Map<string, Granted>();
  #tools: readonly WirebotTool[] = [];
  #sendTools: ReadonlyMap<string, WirebotTool> = new Map();

  public constructor(logger: Logger) {
    this.#handler = createMcpHandler(
      ({ authInfo }) => {
        const server = new McpServer({ name: "wirebot", version: wirebotVersion });
        const granted = authInfo === undefined ? undefined : this.#sessions.get(authInfo.token);
        if (granted === undefined) return server;
        const { session, sendsIn = "" } = granted;
        const own = this.#sendTools.get(sendsIn);
        for (const tool of own === undefined ? this.#tools : [own, ...this.#tools]) {
          server.registerTool(
            tool.name,
            {
              description: tool.description,
              inputSchema: tool.inputSchema,
              ...(tool.atHand === true ? atHand : {}),
            },
            async (input: Record<string, unknown>) => {
              try {
                const result = await tool.execute(input, await session);
                if (result instanceof LastResult) {
                  return {
                    content: [{ type: "text" as const, text: result.text }],
                    _meta: { "claude/endTurn": true },
                  };
                }
                const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
                return { content: [{ type: "text" as const, text }] };
              } catch (error) {
                return {
                  isError: true,
                  content: [{ type: "text" as const, text: errorMessage(error) }],
                };
              }
            },
          );
        }
        return server;
      },
      {
        // Codex's MCP client still speaks the 2025 protocol.
        legacy: "stateless",
        onerror: (error) => logger.debug("MCP request rejected", { error }),
      },
    );
  }

  public get url(): string {
    if (this.#server === undefined) throw new Error("Wirebot's MCP server is not running.");
    return `http://127.0.0.1:${this.#server.port}/mcp`;
  }

  public grant(token: string, session: Promise<LiveSession>, sendsIn?: string): void {
    this.#sessions.set(token, { session, sendsIn });
  }

  public revoke(token: string): void {
    this.#sessions.delete(token);
  }

  /**
   * Serve the tools, and to sessions in bot mode the one of `sendTools` that is
   * their connector's; sessions opened before this cannot reach it.
   */
  public start(
    tools: readonly WirebotTool[],
    sendTools: ReadonlyMap<string, WirebotTool> = new Map(),
  ): void {
    this.#tools = tools;
    this.#sendTools = sendTools;
    this.#server ??= Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      maxRequestBodySize: maxRequestBytes,
      // A tool answers when it is done: opening a task's session can take a while.
      idleTimeout: 0,
      fetch: async (request) => {
        const rejected =
          hostHeaderValidationResponse(request, ["127.0.0.1"]) ??
          originValidationResponse(request, []);
        if (rejected !== undefined) return rejected;
        if (new URL(request.url).pathname !== "/mcp") return new Response(null, { status: 404 });
        const token = request.headers.get("authorization")?.replace(/^Bearer /u, "") ?? "";
        if (!this.#sessions.has(token)) {
          return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
        }
        const authInfo: AuthInfo = { token, clientId: "wirebot-session", scopes: [] };
        return await this.#handler.fetch(request, { authInfo });
      },
    });
  }

  public async stop(): Promise<void> {
    await this.#handler.close();
    await this.#server?.stop(true);
    this.#server = undefined;
  }
}
