/**
 * Wirebot's own MCP server, which every agent session gets as `wirebot`.
 * Each session calls it with its own bearer token, so a tool knows which chat
 * and session it acts for. The tools themselves belong to the modules that
 * own what they touch (conversations, scheduled runs).
 */
import { timingSafeEqual } from "node:crypto";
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
import type { ToolAccess, ToolTarget } from "../conversation/sessions.js";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { wirebotVersion } from "../shared/version.js";

export interface WirebotTool<Input extends z.ZodObject = z.ZodObject> {
  readonly name: string;
  readonly description: string;
  /** The server checks a call's input against it before `execute` sees it. */
  readonly inputSchema: Input;
  /** Only the chat's own sessions get it: a consulted model reads, and asks no one else. */
  readonly chatOnly: boolean;
  execute(input: z.infer<Input>, session: LiveSession): Promise<unknown>;
}

/** A tool whose `execute` reads its input as its schema types it. */
export function wirebotTool<Input extends z.ZodObject>(tool: WirebotTool<Input>): WirebotTool {
  return tool;
}

const maxRequestBytes = 64 * 1_024;

export class WirebotMcpServer implements ToolAccess {
  #server: ReturnType<typeof Bun.serve> | undefined;
  readonly #handler: McpHttpHandler;
  readonly #targets = new Map<string, ToolTarget>();
  #tools: readonly WirebotTool[] = [];

  public constructor(logger: Logger) {
    this.#handler = createMcpHandler(
      ({ authInfo }) => {
        const server = new McpServer({ name: "wirebot", version: wirebotVersion });
        const target = authInfo === undefined ? undefined : this.#targets.get(authInfo.token);
        for (const tool of this.#tools) {
          if (target === undefined || (tool.chatOnly && target.consultation)) continue;
          server.registerTool(
            tool.name,
            { description: tool.description, inputSchema: tool.inputSchema },
            async (input: Record<string, unknown>) => {
              try {
                const result = await tool.execute(input, await target.session);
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
        onerror: (error) => logger.debug("MCP request rejected", { error: errorMessage(error) }),
      },
    );
  }

  public get url(): string {
    if (this.#server === undefined) throw new Error("Wirebot's MCP server is not running.");
    return `http://127.0.0.1:${this.#server.port}/mcp`;
  }

  public grant(token: string, target: ToolTarget): void {
    this.#targets.set(token, target);
  }

  public revoke(token: string): void {
    this.#targets.delete(token);
  }

  /** Serve the tools; sessions opened before this cannot reach it. */
  public start(tools: readonly WirebotTool[]): void {
    this.#tools = tools;
    this.#server ??= Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      maxRequestBodySize: maxRequestBytes,
      // A tool answers when it is done, which for ask_model can take minutes.
      idleTimeout: 0,
      fetch: async (request) => {
        const rejected =
          hostHeaderValidationResponse(request, ["127.0.0.1"]) ??
          originValidationResponse(request, []);
        if (rejected !== undefined) return rejected;
        if (new URL(request.url).pathname !== "/mcp") return new Response(null, { status: 404 });
        const token = this.authorized(request.headers.get("authorization") ?? "");
        if (token === undefined) {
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

  /** The session token a request carries, compared in constant time. */
  private authorized(header: string): string | undefined {
    const supplied = Buffer.from(header);
    for (const token of this.#targets.keys()) {
      const expected = Buffer.from(`Bearer ${token}`);
      if (supplied.length === expected.length && timingSafeEqual(supplied, expected)) return token;
    }
    return undefined;
  }
}
