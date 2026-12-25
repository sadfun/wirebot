/** The tools every session gets for its chat: reacting, and reading a chat's history. */
import { z } from "zod";
import { type WirebotTool, wirebotTool } from "../mcp/server.js";
import { forNobody } from "./messaging.js";
import type { LiveSession } from "./session.js";
import type { IndexedEntry, Transcripts } from "./transcript.js";

/** How much of a record one call returns, in characters. */
const pageLength = 60_000;

const chat = z
  .string()
  .trim()
  .min(1)
  .max(2_048)
  .optional()
  .describe("A chat's id from chats, or a task's `chat`; this chat when omitted.");

export function conversationTools(transcripts: Transcripts): readonly WirebotTool[] {
  return [
    wirebotTool({
      name: "react_to_last_message",
      description:
        "React to the user's latest message with an emoji or :shortcode:. The reaction can be the whole response. With a reply, react first and write your reply after it: only what follows your last tool call reaches the person.",
      inputSchema: z.strictObject({ reaction: z.string().trim().min(1).max(128) }),
      execute: async (input, session) => {
        const react = session.invocation.react;
        if (react === undefined) throw new Error("There is no message to react to.");
        await react(input.reaction);
        return "Reaction set. Write your reply now, if there is one: what you wrote before this call did not reach the person.";
      },
    }),
    wirebotTool({
      name: "conversation_history",
      description:
        "Read this chat's record, or another chat's, a task's included: what people and Wirebot said, and what each agent answered and did before it answered (`did`). Entries come whole and in order, newest last, as many as fit; `earlier` is the `before` that reads on. An entry too long to come whole says where it `continues_at`: read on with its `index` and that `offset`.",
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
        index: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("Read this entry alone, from offset."),
        offset: z.number().int().nonnegative().optional().describe("Used with index."),
      }),
      execute: async (input, session) => {
        const id = await readable(transcripts, session, input.chat);
        if (input.index === undefined) {
          return latest(await transcripts.history(id, input.before, input.limit ?? 20));
        }
        const [entry] = await transcripts.history(id, input.index + 1, 1);
        if (entry?.index !== input.index) throw new Error(`There is no entry ${input.index}.`);
        return pageOf(entry, input.offset ?? 0);
      },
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
      execute: async (input, session) => {
        const id = await readable(transcripts, session, input.chat);
        return await transcripts.search(id, input.query, input.limit ?? 10);
      },
    }),
  ];
}

/** The latest of the entries that fit in one page, whole. */
function latest(entries: readonly IndexedEntry[]): object {
  const fitting: IndexedEntry[] = [];
  let left = pageLength;
  for (const entry of entries.toReversed()) {
    left -= entry.text.length + workOf(entry).length;
    if (left < 0) break;
    fitting.unshift(entry);
  }
  const newest = entries.at(-1);
  if (newest === undefined) return { entries };
  const shown = fitting.length === 0 ? [newest] : fitting;
  const first = shown[0]?.index ?? 0;
  return {
    entries: shown.map((entry) => pageOf(entry, 0)),
    ...(first === 0 ? {} : { earlier: first }),
  };
}

/** An entry from an offset, as much as fits in one page: what was said, then what was done before it. */
function pageOf(entry: IndexedEntry, offset: number): object {
  const { did: _did, text, ...about } = entry;
  const all = `${text}${workOf(entry)}`;
  const end = offset + pageLength;
  const did = all.slice(Math.max(offset, text.length), end);
  return {
    ...about,
    text: text.slice(offset, end),
    ...(did.length === 0 ? {} : { did }),
    ...(end < all.length ? { continues_at: end } : {}),
  };
}

function workOf(entry: IndexedEntry): string {
  return entry.did?.join("\n") ?? "";
}

/**
 * The chat a read names: this one when it names none, another only for work
 * that is someone's. An agent that names it wrongly is told so, rather than
 * that nothing was said there.
 */
async function readable(
  transcripts: Transcripts,
  session: LiveSession,
  chat: string | undefined,
): Promise<string> {
  if (chat === undefined || chat === session.origin.conversationKey) {
    return session.origin.conversationKey;
  }
  if (session.invocation.owner === undefined) throw new Error(forNobody);
  const [first] = await transcripts.history(chat, 1, 1);
  if (first === undefined) {
    throw new Error(`There is no record of a chat ${chat}. The chats tool lists the chats by id.`);
  }
  return chat;
}
