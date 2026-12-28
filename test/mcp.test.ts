import { describe, expect, test } from "bun:test";
import type { CallToolResult, DiscoverResult, ListToolsResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { LiveSession } from "../src/conversation/session.js";
import { WirebotMcpServer, wirebotTool } from "../src/mcp/server.js";
import { Logger } from "../src/shared/logger.js";

const logger = new Logger("error");
const version = "2026-07-28";

describe("Wirebot's MCP server", () => {
  test("MCP serves each session its own tools and refuses everyone else", async () => {
    const server = new WirebotMcpServer(logger);
    const marks: string[] = [];
    // A tool of the test's own: what is under test is the server, not a tool.
    server.start([
      wirebotTool({
        name: "mark",
        description: "Mark the session's message with a word.",
        inputSchema: z.strictObject({ word: z.string().trim().min(1) }),
        execute: async (input, session) => {
          marks.push(`${await session.invocation.ownerName}:${input.word}`);
          return "Marked.";
        },
      }),
    ]);
    const session = (name: string) =>
      Promise.resolve({ invocation: { ownerName: name } } as unknown as LiveSession);
    server.grant("chat-a", session("first"));
    server.grant("chat-b", session("other"));
    const request = async <Result = CallToolResult>(
      token: string,
      method: string,
      params: Record<string, unknown> = {},
      headers: Record<string, string> = {},
    ) => {
      const response = await fetch(server.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": version,
          "Mcp-Method": method,
          ...(method === "tools/call" ? { "Mcp-Name": String(params.name) } : {}),
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": version,
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      });
      return { response, body: (await response.json()) as { result: Result } };
    };
    const mark = (token: string, word = "one") =>
      request(token, "tools/call", { name: "mark", arguments: { word } });
    try {
      const discovery = await request<DiscoverResult>("chat-a", "server/discover");
      expect(discovery.response.status).toBe(200);
      expect(discovery.body.result.supportedVersions).toContain(version);
      expect(discovery.body.result._meta?.["io.modelcontextprotocol/serverInfo"]).toMatchObject({
        name: "wirebot",
      });
      const tools = await request<ListToolsResult>("chat-a", "tools/list");
      expect(tools.body.result.tools.map((tool) => tool.name)).toEqual(["mark"]);

      expect((await fetch(server.url)).status).toBe(401);
      expect((await mark("someone-else")).response.status).toBe(401);
      const oversized = await fetch(server.url, {
        method: "POST",
        headers: { Authorization: "Bearer chat-a" },
        body: " ".repeat(1_100_000),
      });
      expect(oversized.status).toBe(413);
      const foreign = { Authorization: "Bearer chat-a", Origin: "https://evil.example" };
      expect((await fetch(server.url, { headers: foreign })).status).toBe(403);
      const rebound = { Authorization: "Bearer chat-a", Host: "evil.example" };
      expect((await fetch(server.url, { headers: rebound })).status).toBe(403);
      const mismatched = await request("chat-a", "tools/list", {}, { "Mcp-Method": "tools/call" });
      expect(mismatched.response.status).toBe(400);

      const results = await Promise.all([mark("chat-a"), mark("chat-b", "two")]);
      expect(results.every(({ body }) => body.result.isError !== true)).toBe(true);
      expect(marks.sort()).toEqual(["first:one", "other:two"]);
      expect((await mark("chat-a", "")).body.result.isError).toBe(true);

      server.revoke("chat-a");
      expect((await mark("chat-a")).response.status).toBe(401);
    } finally {
      await server.stop();
    }
  });
});
