import { describe, expect, test } from "bun:test";
import type { CallToolResult, DiscoverResult, ListToolsResult } from "@modelcontextprotocol/server";
import { Collection } from "discord.js";
import {
  reactToDiscordMessage,
  reactToSlackMessage,
  reactToTelegramMessage,
  slackReaction,
  unicodeReaction,
} from "../src/channels/reactions.js";
import type { Conversations } from "../src/conversation/service.js";
import type { LiveSession } from "../src/conversation/session.js";
import { conversationTools } from "../src/conversation/tools.js";
import type { Transcripts } from "../src/conversation/transcript.js";
import { WirebotMcpServer } from "../src/mcp/server.js";
import { Logger } from "../src/shared/logger.js";

const logger = new Logger("error");
const version = "2026-07-28";

describe("Message reactions", () => {
  test("converts shortcodes, presentation variants, and skin tones without changing the emoji", () => {
    for (const name of [":thumbsup:", ":+1:"]) expect(unicodeReaction(name)).toBe("👍");
    expect(unicodeReaction(":heart:")).toBe("❤️");
    expect(unicodeReaction(":thumbsup::skin-tone-4:")).toBe("👍🏽");
    expect(slackReaction("👍🏽")).toBe("+1::skin-tone-4");
    expect(slackReaction("❤️")).toBe("heart");
    expect(slackReaction("❤")).toBe("heart");
    expect(slackReaction(":party_blob:")).toBe("party_blob");
    expect(unicodeReaction("👨‍💻")).toBe("👨‍💻");
    for (const invalid of ["", "hello", ":unknown_reaction:", "👍👍", "hi 👍", "::"]) {
      expect(() => unicodeReaction(invalid)).toThrow();
    }
  });

  test("uses provider APIs, handles duplicates, and preserves provider failures", async () => {
    const telegram: unknown[][] = [];
    const api = {
      setMessageReaction: async (...args: unknown[]) => {
        telegram.push(args);
        return true;
      },
    };
    await reactToTelegramMessage(api, -123, 42, ":heart:");
    expect(telegram[0]).toEqual([-123, 42, [{ type: "emoji", emoji: "❤" }]]);
    await reactToTelegramMessage(api, -123, 43, ":custom_emoji_123456789:");
    expect(telegram[1]).toEqual([
      -123,
      43,
      [{ type: "custom_emoji", custom_emoji_id: "123456789" }],
    ]);
    await reactToTelegramMessage(api, -123, 44, ":100:");
    expect(telegram[2]).toEqual([-123, 44, [{ type: "emoji", emoji: "💯" }]]);

    const slack: unknown[] = [];
    const web = {
      reactions: {
        add: async (args: unknown) => {
          slack.push(args);
          return {};
        },
      },
    };
    await reactToSlackMessage(web, "C123", "100.123456", "👍🏽");
    expect(slack[0]).toEqual({ channel: "C123", timestamp: "100.123456", name: "+1::skin-tone-4" });
    web.reactions.add = async () => {
      throw { data: { error: "already_reacted" } };
    };
    await reactToSlackMessage(web, "C123", "100.123456", ":thumbsup:");
    const denied = new Error("missing_scope");
    web.reactions.add = async () => {
      throw denied;
    };
    await expect(reactToSlackMessage(web, "C123", "100.123456", "👍")).rejects.toBe(denied);
    api.setMessageReaction = async () => {
      throw new Error("REACTION_INVALID");
    };
    await expect(reactToTelegramMessage(api, -123, 42, "👍")).rejects.toThrow("REACTION_INVALID");

    const discord: string[] = [];
    const message = {
      react: async (emoji: string) => {
        discord.push(emoji);
      },
      guild: {
        emojis: {
          fetch: async () =>
            new Collection([
              ["123456789012345678", { name: "party_blob", id: "123456789012345678" }],
            ]),
        },
      },
    };
    await reactToDiscordMessage(message, ":thumbsup:");
    await reactToDiscordMessage(message, ":party_blob:");
    await reactToDiscordMessage(message, "<a:party_blob:123456789012345678>");
    expect(discord).toEqual(["👍", "123456789012345678", "<a:party_blob:123456789012345678>"]);
    await expect(reactToDiscordMessage(message, ":missing:")).rejects.toThrow("No unique Discord");
  });

  test("MCP serves each session its own tools and refuses everyone else", async () => {
    const server = new WirebotMcpServer(logger);
    const reactions: string[] = [];
    server.start(
      conversationTools({} as Conversations, {} as Transcripts, [{ id: "codex", name: "Codex" }]),
    );
    const target = (text: string, consultation = false) => ({
      consultation,
      session: Promise.resolve({
        invocation: {
          react: async (reaction: string) => {
            reactions.push(`${text}:${reaction}`);
          },
        },
      } as unknown as LiveSession),
    });
    server.grant("chat-a", target("first"));
    server.grant("chat-b", target("other"));
    server.grant("consulted", target("consulted", true));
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
    const react = (token: string, reaction = "👍") =>
      request(token, "tools/call", { name: "react_to_last_message", arguments: { reaction } });
    try {
      const discovery = await request<DiscoverResult>("chat-a", "server/discover");
      expect(discovery.response.status).toBe(200);
      expect(discovery.body.result.supportedVersions).toContain(version);
      expect(discovery.body.result._meta?.["io.modelcontextprotocol/serverInfo"]).toMatchObject({
        name: "wirebot",
      });
      const tools = await request<ListToolsResult>("chat-a", "tools/list");
      expect(tools.body.result.tools.map((tool) => tool.name)).toEqual([
        "react_to_last_message",
        "conversation_history",
        "conversation_search",
        "ask_model",
      ]);
      const consulted = await request<ListToolsResult>("consulted", "tools/list");
      expect(consulted.body.result.tools.map((tool) => tool.name)).toEqual([
        "conversation_history",
        "conversation_search",
      ]);

      expect((await fetch(server.url)).status).toBe(401);
      expect((await react("someone-else")).response.status).toBe(401);
      const oversized = await fetch(server.url, {
        method: "POST",
        headers: { Authorization: "Bearer chat-a" },
        body: " ".repeat(80_000),
      });
      expect(oversized.status).toBe(413);
      const foreign = { Authorization: "Bearer chat-a", Origin: "https://evil.example" };
      expect((await fetch(server.url, { headers: foreign })).status).toBe(403);
      const rebound = { Authorization: "Bearer chat-a", Host: "evil.example" };
      expect((await fetch(server.url, { headers: rebound })).status).toBe(403);
      const mismatched = await request("chat-a", "tools/list", {}, { "Mcp-Method": "tools/call" });
      expect(mismatched.response.status).toBe(400);

      const results = await Promise.all([react("chat-a"), react("chat-b", ":heart:")]);
      expect(results.every(({ body }) => body.result.isError !== true)).toBe(true);
      expect(reactions.sort()).toEqual(["first:👍", "other::heart:"]);
      expect((await react("chat-a", "")).body.result.isError).toBe(true);

      server.revoke("chat-a");
      expect((await react("chat-a")).response.status).toBe(401);
    } finally {
      await server.stop();
    }
  });
});
