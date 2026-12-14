/** The tools every session gets for its chat: reacting, reading the chat, and consulting another model. */
import { z } from "zod";
import { type WirebotTool, wirebotTool } from "../mcp/server.js";
import { truncate } from "../shared/text.js";
import type { Conversations } from "./service.js";
import type { TranscriptEntry, Transcripts } from "./transcript.js";

const longestEntry = 4_000;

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
        "Read this chat's history, including what the user said with other models (each entry names its agent and model). Returns entries in order, newest last.",
      inputSchema: z.strictObject({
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
      execute: async (input, session) => {
        const entries = await transcripts.read(session.origin.conversationKey);
        const end = Math.min(input.before ?? entries.length, entries.length);
        const start = Math.max(0, end - (input.limit ?? 20));
        return entries.slice(start, end).map((entry, offset) => shown(entry, start + offset));
      },
    }),
    wirebotTool({
      name: "conversation_search",
      description:
        "Search this chat's history, including what the user discussed with other models, for messages containing all the given words. Newest first.",
      inputSchema: z.strictObject({
        query: z.string().trim().min(1).max(500),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      chatOnly: false,
      execute: async (input, session) =>
        await transcripts.search(session.origin.conversationKey, input.query, input.limit ?? 10),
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

function shown(
  entry: TranscriptEntry,
  index: number,
): TranscriptEntry & { readonly index: number } {
  return { ...entry, index, text: truncate(entry.text, longestEntry) };
}
