/** Wirebot's chats, tasks and schedules as they are, between agents and a messenger that a test plays. */
import { join } from "node:path";
import { sessionNotFound } from "../../src/acp/errors.js";
import type { Agents } from "../../src/agents/registry.js";
import { RunMessages } from "../../src/automations/answer.js";
import { ScheduledRunsEngine } from "../../src/automations/engine.js";
import { Schedules } from "../../src/automations/schedules.js";
import { AutomationStore } from "../../src/automations/store.js";
import { Delegations } from "../../src/conversation/delegation.js";
import { sendTool } from "../../src/conversation/send-tool.js";
import { Conversations } from "../../src/conversation/service.js";
import { SessionRecords } from "../../src/conversation/session-records.js";
import { Sessions } from "../../src/conversation/sessions.js";
import { Tasks } from "../../src/conversation/tasks.js";
import { Transcripts } from "../../src/conversation/transcript.js";
import { Turns } from "../../src/conversation/turns.js";
import type {
  MessagingChannel,
  OutboundMessage,
  ProviderReference,
} from "../../src/core/channel.js";
import { Chats } from "../../src/core/chats.js";
import { ConversationStore } from "../../src/core/conversation-store.js";
import { Questions } from "../../src/core/questions.js";
import { WirebotSettingsStore } from "../../src/core/settings-store.js";
import { Logger } from "../../src/shared/logger.js";
import { openStorage } from "../../src/storage/schema.js";

const connector = "slack";
export const reference = (
  resource: ProviderReference["resource"],
  id: string,
): ProviderReference => ({ provider: connector, resource, id });

/** What an agent was asked, for the test to answer. */
interface Asked {
  readonly session: string;
  readonly text: string;
  /** The agent starts to call a tool, which may give it something. */
  calls(title: string, content?: readonly object[]): void;
  answer(text: string): void;
}

interface Listener {
  update(update: object): void;
  disconnected(error: Error): void;
}

/** Until something is so. */
export async function until<T>(what: () => T | undefined | false): Promise<T> {
  for (let tries = 0; tries < 1000; tries += 1) {
    const found = what();
    if (found !== undefined && found !== false) return found;
    await Bun.sleep(2);
  }
  throw new Error("It did not come to that.");
}

/** One life of Wirebot on a data folder. The agents' sessions (`kept`) outlive it. */
export function wirebot(data: string, kept: Set<string>) {
  const waits = { opening: async () => {}, publishing: async () => {} };
  /** What is in the chats, as `chat: words`. */
  const said: string[] = [];
  /** The chats the bot was seen typing in. */
  const typing: string[] = [];
  const asked: Asked[] = [];
  const listeners = new Map<string, Listener>();

  const prompt = (session: string, text: string): void => {
    const update = (sessionUpdate: string, more: object): void =>
      listeners.get(session)?.update({ sessionUpdate, ...more });
    update("state_update", { state: "running" });
    asked.push({
      session,
      text,
      calls: (title, content) => {
        const toolCallId = crypto.randomUUID();
        update("tool_call_update", { toolCallId, title, status: "pending", content });
      },
      answer: (words) => {
        const content = { type: "text", text: words };
        update("agent_message_chunk", { messageId: crypto.randomUUID(), content });
        update("state_update", { state: "idle", stopReason: "end_turn" });
      },
    });
  };
  const request = async (method: string, params: { sessionId: string; prompt: object[] }) => {
    const setup = { configOptions: [], availableCommands: [] };
    switch (method) {
      case "session/new": {
        const sessionId = `session ${kept.size + 1}`;
        kept.add(sessionId);
        await waits.opening();
        return { sessionId, ...setup };
      }
      case "session/resume":
        if (!kept.has(params.sessionId)) throw sessionNotFound(params.sessionId);
        await waits.opening();
        return setup;
      case "session/prompt": {
        const words = params.prompt.map((block) => ("text" in block ? block.text : ""));
        setTimeout(() => prompt(params.sessionId, words.join("\n")));
      }
    }
    return {};
  };
  const agent = {
    id: "codex",
    name: "Codex",
    context: async () => ({ request, notify: async () => undefined }),
    capabilities: async () => ({ prompt: {}, mcp: { http: {} } }),
    sessionSetup: async () => ({ configOptions: [], availableCommands: [] }),
    knownAuthStatus: async () => ({ state: "authenticated" }),
    setTitle: async () => undefined,
    close: async () => undefined,
    discard: async () => undefined,
    listen: (session: string, listener: Listener) => {
      listeners.set(session, listener);
      return () => listeners.delete(session);
    },
  };
  const agents = {
    list: () => [agent],
    find: () => agent,
    get: () => agent,
    starting: () => agent,
    share: async () => undefined,
    sharedInstructions: async () => "",
    providerOf: (id: string) => id,
    variant: (id: string) => id,
    isReadOnly: () => false,
    modes: () => ({}),
    profile: () => ({}),
  } as unknown as Agents;

  const responder = (chat: string) => ({
    sendText: async (text: string) => void said.push(`${chat}: ${text}`),
    showTyping: async () => void typing.push(chat),
    createStream: () => ({
      start: async () => undefined,
      show: () => undefined,
      complete: async (text: string) => {
        if (text !== "") said.push(`${chat}: ${text}`);
        return [];
      },
    }),
  });
  const channel = {
    name: connector,
    responder,
    named: (id: string) => id,
    openChat: async (beside: string, _: ProviderReference, title: string) => ({
      key: `${beside}:own`,
      title,
    }),
    publish: async (chat: string, { text }: OutboundMessage) => {
      await waits.publishing();
      said.push(`${chat}: ${text}`);
      return [];
    },
  } as unknown as MessagingChannel;

  const logger = new Logger("error");
  const storage = openStorage(data, logger);
  const store = new AutomationStore(storage);
  const tasks = new Tasks(storage);
  const turns = new Turns(storage);
  const transcripts = new Transcripts(storage, join(data, "records"));
  const channels = [channel];
  const workspace = data;
  const outboundDirectory = join(data, "out");
  const preferences = new WirebotSettingsStore(storage);
  const settings = () => preferences.read();
  const sessions = new Sessions({
    storage,
    agents,
    tools: { url: "", grant: () => undefined, revoke: () => undefined },
    transcripts,
    records: new SessionRecords(storage),
    settings,
    chatIds: ({ conversationKey: chat }) => (chat.startsWith("task:") ? undefined : chat),
    workspace,
    outboundDirectory,
    container: false,
    logger,
  });
  const conversations = new Conversations({
    storage,
    agents,
    sessions,
    store: new ConversationStore(storage),
    transcripts,
    turns,
    settings,
    transcriber: undefined,
    logger,
  });
  const chats = new Chats(storage, channels, logger);
  const runMessages = new RunMessages({
    storage,
    store,
    turns,
    conversations,
    channels,
    transcripts,
    workspace,
    outboundDirectory,
    logger,
  });
  const mayGoOn = async () => true;
  const engine = new ScheduledRunsEngine({
    store,
    conversations,
    mayGoOn,
    messages: runMessages,
    workspace,
    logger,
  });
  const delegations = new Delegations({
    storage,
    agents,
    conversations,
    transcripts,
    tasks,
    turns,
    chats,
    mayGoOn,
    questions: new Questions(),
    runMessages,
    startingOptions: () => ({}),
    logger,
  });
  const tool = sendTool(channel, { workspace, outboundDirectory });
  return {
    waits,
    said,
    typing,
    preferences,
    transcripts,
    storage,
    sessions,
    conversations,
    delegations,
    tasks,
    turns,
    schedules: new Schedules({ store, conversations, chats }),
    start: () => {
      engine.start(connector);
      delegations.start(connector);
    },
    /** Look at what is due, as it does twice a minute. */
    look: () => engine.start(connector),
    /** The next that an agent is asked with such words in it. */
    asked: async (words: string): Promise<Asked> =>
      await until(() => {
        const at = asked.findIndex(({ text }) => text.includes(words));
        return at >= 0 && asked.splice(at, 1)[0];
      }),
    /** As an agent does in bot mode, from a chat's session. */
    sendToUser: async (chat: string, text: string) =>
      await tool.execute({ text }, await until(() => conversations.live(chat))),
    say: async (chat: string, person: string, text: string) =>
      await conversations.send({
        conversationKey: chat,
        connector,
        sender: person,
        text,
        isCommand: text.startsWith("/"),
        syntheticText: false,
        attachments: [],
        invocation: {
          responder: channel.responder(chat, reference("user", person)),
          owner: reference("user", person),
        },
        guest: false,
      }),
  };
}
