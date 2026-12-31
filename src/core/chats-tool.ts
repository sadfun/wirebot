/** `chats`: how an agent finds a chat to write to, which Telegram's own API does not list. */
import { z } from "zod";
import { type WirebotTool, wirebotTool } from "../mcp/server.js";
import type { Chats } from "./chats.js";

const listed = 50;

export function chatsTool(chats: Chats): WirebotTool {
  return wirebotTool({
    name: "chats",
    description: `The chats Wirebot has talked in here, the latest used first, up to ${listed}: each with its title, the people who wrote there last and the ids its messenger's API knows it by. Use it to find the chat to write in when the user names one, as in Telegram, whose bots cannot list theirs.`,
    inputSchema: z.strictObject({
      words: z
        .string()
        .trim()
        .max(200)
        .default("")
        .describe("Only chats with this in their title, people's names or ids."),
    }),
    execute: async ({ words }) => ({ chats: chats.find(words, listed) }),
  });
}
