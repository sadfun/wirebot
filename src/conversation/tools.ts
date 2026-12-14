/** The tools every session gets for its chat: reacting, reading a chat, and consulting another model. */
import { z } from "zod";
import { type WirebotTool, wirebotTool } from "../mcp/server.js";
import { truncate } from "../shared/text.js";
import { forNobody } from "./messaging.js";
import type { Conversations } from "./service.js";
import type { LiveSession } from "./session.js";
import type { Transcripts } from "./transcript.js";

const longestEntry = 4_000;

const chat = z
  .string()
  .trim()
  .min(1)
  .max(2_048)
  .optional()
  .describe("A chat's id from chats; this chat when omitted.");

export function conversationTools(
  conversations: Conversations,
  transcripts: Transcripts,
  agents: readonly { readonly id: string; readonly name: string }[],
): readonly WirebotTool[] {
  const agentIds = agents.map((agent) => agent.id) as [string, ...string[]];
  return [
    wirebotTool({
      name: "react_to_last_message",
      description:
        "React to the user's latest message with an emoji or :shortcode:. A reaction can accompany a reply or be the whole response.",
      inputSchema: z.strictObject({ reaction: z.string().trim().min(1).max(128) }),
      chatOnly: true,
      execute: async (input, session) => {
        const react = session.invocation.react;
        if (react === undefined) throw new Error("There is no message to react to.");
        await react(input.reaction);
        return "Reaction set.";
      },
    }),
    wirebotTool({
      name: "conversation_history",
      description:
        "Read this chat's history, or another chat's, including what was said with other models (each entry names its agent and model). Returns entries in order, newest last.",
      inputSchema: z.strictObject({
        chat,
        before: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("Read entries before this index; omit for the latest."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("How many entries; 20 by default."),
      }),
      chatOnly: false,
      execute: async (input, session) =>
        (
          await transcripts.history(readable(session, input.chat), input.before, input.limit ?? 20)
        ).map((entry) => ({ ...entry, text: truncate(entry.text, longestEntry) })),
    }),
    wirebotTool({
      name: "conversation_search",
      description:
        "Search this chat's history, or another chat's, including what was discussed with other models, for messages containing all the given words. Newest first.",
      inputSchema: z.strictObject({
        chat,
        query: z.string().trim().min(1).max(500),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      chatOnly: false,
      execute: async (input, session) =>
        await transcripts.search(readable(session, input.chat), input.query, input.limit ?? 10),
    }),
    wirebotTool({
      name: "ask_model",
      description: `Ask another model for a second opinion, a review or an answer, and get its reply. It can read this chat's history and the workspace but changes nothing. Agents: ${agents.map((agent) => `${agent.id} (${agent.name})`).join(", ")}. Omit model for the agent's default; an unknown model is refused with the list of its models.`,
      inputSchema: z.strictObject({
        agent: z.enum(agentIds),
        model: z.string().trim().min(1).max(200).optional(),
        question: z
          .string()
          .trim()
          .min(1)
          .max(50_000)
          .describe("Everything the other model needs; it does not see your context."),
      }),
      chatOnly: true,
      execute: async (input, session) =>
        await conversations.consult(session, input.agent, input.model, input.question),
    }),
  ];
}

/** The chat a read names: this one when it names none, another only for work that is someone's. */
function readable(session: LiveSession, chat: string | undefined): string {
  if (chat === undefined || chat === session.origin.conversationKey) {
    return session.origin.conversationKey;
  }
  if (session.invocation.owner === undefined) throw new Error(forNobody);
  return chat;
}
