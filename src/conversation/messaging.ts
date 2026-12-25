/** The tools an agent writes to chats with: which chats there are, and sending to one. */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { OutboundMessage } from "../core/channel.js";
import type { Chats, KnownChat } from "../core/chats.js";
import { type WirebotTool, wirebotTool } from "../mcp/server.js";
import type { Logger } from "../shared/logger.js";
import { takeAttachments } from "./attachments.js";
import { delivered, lostText, stageFiles, unattachedText } from "./output-files.js";
import type { LiveSession } from "./session.js";
import { modelOf } from "./sessions.js";
import type { Transcripts } from "./transcript.js";

export interface MessagingOptions {
  readonly chats: Chats;
  readonly transcripts: Transcripts;
  readonly workspace: string;
  readonly outboundDirectory: string;
  readonly logger: Logger;
}

/** How many chats one listing shows. */
const listedChats = 100;

/** A guest's mention is work for nobody: it reaches no chat but the one it came from. */
export const forNobody = "This work is for nobody, so it reaches no other chat.";

/** A chat's id, as `chats` lists it. */
export const chatId = z.string().trim().min(1).max(2_048);

export function messagingTools(options: MessagingOptions): readonly WirebotTool[] {
  return [
    wirebotTool({
      name: "chats",
      description: `List the chats you can write to with send_message, latest first: direct chats with people, groups, channels and threads, on every messenger Wirebot is connected to. A chat is listed once someone has written to Wirebot in it; Slack and Discord also list the channels the bot is in. Each id works with send_message, conversation_history and conversation_search. The chat this session belongs to is marked current. Shows ${listedChats} at most: \`more\` says how many it left out, and a query finds them.`,
      inputSchema: z.strictObject({
        query: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe("Only chats whose title, people or id contain this, in any case."),
      }),
      execute: async (input, session) => {
        if (session.invocation.owner === undefined) throw new Error(forNobody);
        const found = (await options.chats.list()).filter(
          (chat) => input.query === undefined || matches(chat, input.query),
        );
        const more = found.length - listedChats;
        return {
          chats: found.slice(0, listedChats).map((chat) => described(chat, session)),
          ...(more > 0 ? { more } : {}),
        };
      },
    }),
    wirebotTool({
      name: "send_message",
      description:
        'Send a message as the bot to a chat from chats: a person\'s direct chat, a group, a channel or a thread, on any messenger Wirebot is connected to. People there can answer it as they answer the bot. To answer in this chat, reply as usual. Files attach as in a reply, with a line of the text for each: <attach path="artifacts/report.pdf"/>.',
      inputSchema: z.strictObject({
        chat: chatId.describe("A chat's id from chats."),
        text: z.string().trim().min(1),
      }),
      execute: async (input, session) => await send(options, session, input.chat, input.text),
    }),
  ];
}

async function send(
  options: MessagingOptions,
  session: LiveSession,
  id: string,
  text: string,
): Promise<string> {
  const { owner, run } = session.invocation;
  if (owner === undefined) throw new Error(forNobody);
  const chat = await destination(options.chats, session, id);
  const { text: words, paths } = takeAttachments(text);
  const staging = join(options.outboundDirectory, crypto.randomUUID());
  try {
    const { workspace } = options;
    const { files, unavailable } = await stageFiles({ workspace, attached: paths }, staging);
    const unattached = unattachedText(unavailable);
    if (unattached !== undefined) throw new Error(`${unattached} Nothing was sent.`);
    const message: OutboundMessage = {
      text: run === undefined ? words : `⏱ ${run.name}\n\n${words}`,
      ...(files.length === 0 ? {} : { attachments: files }),
      // In the run's own chat, its message can take the chat on to the run's session.
      ...(run === undefined || chat.id !== session.origin.conversationKey
        ? {}
        : {
            actions: [{ label: "Continue this run", command: { name: "continue", args: run.id } }],
          }),
    };
    const lost = await options.chats.publish(chat.target, message);
    await record(options, session, chat, message.text, delivered(files, lost));
    return [`Sent to ${chat.title ?? chat.id}.`, lostText(lost)].filter(Boolean).join(" ");
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The chat a session works in for the person: its own, or the one its hidden task was handed over in. */
export function personChat(session: LiveSession): string {
  return session.invocation.personChat ?? session.origin.conversationKey;
}

/** Where a message goes, or a task's chat is opened: what either needs of a chat. */
type Destination = Pick<KnownChat, "id" | "channel" | "target" | "title">;

/**
 * The chat an id names. The work's own chat is where its invocation says, also
 * when nobody has written there since Wirebot began noting chats (a schedule's).
 */
export async function destination(
  chats: Chats,
  session: LiveSession,
  id: string,
): Promise<Destination> {
  const { deliveryTarget } = session.invocation;
  if (id === personChat(session) && deliveryTarget !== undefined) {
    return { id, channel: session.origin.connector, target: deliveryTarget, title: "this chat" };
  }
  const chat = await chats.find(id);
  if (chat === undefined) throw new Error(`There is no chat ${id}. The chats tool lists them.`);
  return chat;
}

/** Keep the message in the record of the chat it went to, where an agent answering there can read it. */
async function record(
  options: MessagingOptions,
  session: LiveSession,
  chat: Destination,
  text: string,
  files: readonly string[],
): Promise<void> {
  const from = session.origin.conversationKey;
  await options.transcripts
    .append(chat.id, {
      at: new Date().toISOString(),
      role: "agent",
      agent: session.agent.id,
      ...modelOf(session.configOptions),
      session: session.ref.sessionId,
      ...(chat.id === from ? {} : { from }),
      ...(files.length === 0 ? {} : { files }),
      text,
    })
    .catch((error: unknown) => options.logger.warn("Could not record a sent message", { error }));
}

function matches(chat: KnownChat, query: string): boolean {
  const wanted = query.toLowerCase();
  return [chat.id, chat.title ?? "", ...chat.people].some((field) =>
    field.toLowerCase().includes(wanted),
  );
}

function described(chat: KnownChat, session: LiveSession) {
  return {
    id: chat.id,
    messenger: chat.channel,
    ...(chat.title === undefined ? {} : { title: chat.title }),
    direct: chat.direct,
    ...(chat.people.length === 0 ? {} : { people: chat.people }),
    ...(chat.lastActive === undefined ? {} : { last_active: chat.lastActive }),
    ...(chat.id === personChat(session) ? { current: true } : {}),
  };
}
