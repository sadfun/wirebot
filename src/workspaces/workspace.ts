/**
 * One workspace as it runs: its bots, and behind them agents, chats and
 * schedules of its own, all kept in one folder. Wirebot runs the main one and
 * any others side by side, and nothing here is shared between them but what
 * `WorkspaceHost` has.
 */
import { realpath, rename } from "node:fs/promises";
import { join } from "node:path";
import { Agents } from "../agents/registry.js";
import { AgentSettings } from "../agents/settings.js";
import { RunMessages } from "../automations/answer.js";
import { ScheduledRunsEngine } from "../automations/engine.js";
import { isAllowed, Schedules } from "../automations/schedules.js";
import { AutomationStore } from "../automations/store.js";
import { automationTool } from "../automations/tool.js";
import { untilAnswered } from "../channels/connect.js";
import { DiscordChannel } from "../channels/discord/channel.js";
import { Journal } from "../channels/journal.js";
import { SlackChannel } from "../channels/slack/channel.js";
import { TelegramChannel } from "../channels/telegram/channel.js";
import type { Messengers } from "../config/env.js";
import { connectorDisplayName } from "../conversation/context.js";
import { Delegations } from "../conversation/delegation.js";
import { delegationTools } from "../conversation/delegation-tools.js";
import type { AgentFolders } from "../conversation/output-files.js";
import { Conversations } from "../conversation/service.js";
import { SessionRecords } from "../conversation/session-records.js";
import { Sessions } from "../conversation/sessions.js";
import { Tasks } from "../conversation/tasks.js";
import { Transcripts } from "../conversation/transcript.js";
import { Turns } from "../conversation/turns.js";
import { Bridge, type WorkspaceCommand } from "../core/bridge.js";
import type { MadeBot, MessagingChannel, ProviderReference } from "../core/channel.js";
import { Chats } from "../core/chats.js";
import { ConversationStore } from "../core/conversation-store.js";
import { Questions } from "../core/questions.js";
import { WirebotSettingsStore } from "../core/settings-store.js";
import { SignIn } from "../core/sign-in.js";
import { WirebotMcpServer } from "../mcp/server.js";
import type { BrowserAuth } from "../miniapp/browser-auth.js";
import { MiniAppController } from "../miniapp/controller.js";
import { agentEnvironment, eventsDirectory, nativeApis } from "../native/apis.js";
import { serveNativeApis } from "../native/server.js";
import { Services } from "../native/services.js";
import { unlessAborted } from "../shared/async.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import { ensureDirectory } from "../shared/fs.js";
import type { Logger } from "../shared/logger.js";
import type { WorkspaceConfig } from "./config.js";

/** Where the web app is, for the messengers' buttons and links to it. */
export interface WebApp {
  /** Its address now: a quick tunnel opened again has another. */
  readonly publicUrl: () => string | undefined;
  /** Without it, Slack and Discord show the settings in the chat. */
  readonly exists: boolean;
}

/** What a workspace has of the Wirebot that runs it. */
export interface WorkspaceHost {
  readonly webApp: WebApp;
  readonly browserAuth: BrowserAuth;
  readonly workspaceCommand: WorkspaceCommand;
  /** Hears of the bots that people make by a link of this workspace's bot. */
  readonly botMade?: (bot: MadeBot) => Promise<string | undefined>;
  /** Wirebot ends: what has not started yet need not. */
  readonly ending: AbortSignal;
}

/** The chats' connectors; where there is no web app, they show the settings in the chat. */
export type ChannelFactory = (
  config: WorkspaceConfig,
  chatSettings: AgentSettings | undefined,
  logger: Logger,
) => MessagingChannel[];

export interface Stoppable {
  stop(): Promise<void>;
}

export interface Workspace {
  readonly channels: readonly MessagingChannel[];
  readonly conversations: Conversations;
  readonly controller: MiniAppController;
  readonly schedules: Schedules;
  /** Why a bot does not work while others of the workspace do, by its connector. */
  readonly problems: ReadonlyMap<string, string>;
  /** Tell the messengers that keep a button to the web app where it is now. */
  announce(): void;
}

/**
 * Start a workspace. It has started once one of its bots has connected: each
 * does by itself, so that a messenger that is down, or refuses its bot, holds
 * up no other. What of it is to be stopped goes to `resources` as it comes up,
 * also when the start fails.
 */
export async function startWorkspace(
  config: WorkspaceConfig,
  host: WorkspaceHost,
  resources: Stoppable[],
  logger: Logger,
  channelsFor: ChannelFactory = createChannels,
): Promise<Workspace> {
  const data = config.dataDirectory;
  const outboundDirectory = join(data, "outbound");

  await ensureDirectory(outboundDirectory);
  const environment = await startNativeAccess(config, logger, resources);
  const agents = await createAgents(config, logger, environment);
  resources.push(agents);
  // As they are before an agent runs, which could put a link in place of its workspace.
  const folders: AgentFolders = {
    workspace: await realpath(config.workspace),
    temporary: await realpath(config.place.temporary),
  };

  const store = new ConversationStore(
    join(data, "conversations.json"),
    logger.child({ component: "conversation-store" }),
  );
  const settings = new WirebotSettingsStore(
    join(data, "settings.json"),
    logger.child({ component: "settings-store" }),
  );
  const automations = new AutomationStore(
    join(data, "automations.json"),
    logger.child({ component: "automation-store" }),
  );
  const records = new SessionRecords(
    join(data, "sessions.json"),
    logger.child({ component: "session-records" }),
  );
  const tasks = new Tasks(join(data, "tasks.json"), logger.child({ component: "task-store" }));
  const turns = new Turns(join(data, "turns.json"), logger.child({ component: "turn-store" }));
  const stores = [store, settings, automations, records, tasks, turns];
  await Promise.all(stores.map(async (stored) => await stored.load()));

  const mcp = new WirebotMcpServer(logger.child({ component: "mcp" }));
  resources.push(mcp);
  const transcripts = new Transcripts(join(data, "transcripts"));
  // The connectors, by name, once they are made below.
  const connectors = new Map<string, MessagingChannel>();
  const sessions = new Sessions({
    agents,
    tools: mcp,
    transcripts,
    records,
    settings: () => settings.read(),
    chatIds: (origin) => connectors.get(origin.connector)?.idsOf?.(origin.conversationKey),
    workspace: config.workspace,
    place: config.place,
    folders,
    outboundDirectory,
    container: config.container,
    logger: logger.child({ component: "sessions" }),
  });
  const conversations = new Conversations({
    agents,
    sessions,
    store,
    transcripts,
    turns,
    settings: () => settings.read(),
    transcriber: agents.transcriber(),
    logger: logger.child({ component: "conversations" }),
  });

  const agentSettings = new AgentSettings(agents, settings);
  const controller = new MiniAppController({
    agents,
    settings: agentSettings,
    store: settings,
    conversations,
    sessions,
  });
  const channels = channelsFor(config, host.webApp.exists ? undefined : agentSettings, logger);
  for (const channel of channels) connectors.set(channel.name, channel);
  // One that has not started yet may have timers to stop already.
  resources.push(...channels);
  const chats = new Chats(await chatsFile(data), channels, logger.child({ component: "chats" }));
  await chats.load();

  const runMessages = new RunMessages({
    channels,
    transcripts,
    ...folders,
    outboundDirectory,
    logger: logger.child({ component: "scheduled-runs" }),
  });
  const scheduledRuns = new ScheduledRunsEngine({
    store: automations,
    conversations,
    turns,
    channels,
    messages: runMessages,
    workspace: config.workspace,
    logger: logger.child({ component: "scheduled-runs" }),
  });
  const schedules = new Schedules({ store: automations, conversations, channels, chats });
  const questions = new Questions();
  const mayGoOn = async (person: ProviderReference): Promise<boolean> =>
    await untilAnswered(
      async () => await isAllowed(channels, person),
      () => false,
      host.ending,
      logger,
    );
  const delegations = new Delegations({
    agents,
    sessions,
    conversations,
    transcripts,
    tasks,
    turns,
    chats,
    mayGoOn,
    questions,
    runMessages,
    startingOptions: (agent) => settings.read().agentOptions[agent] ?? {},
    logger: logger.child({ component: "delegation" }),
  });
  mcp.start([...delegationTools(delegations, agents), automationTool(schedules)]);

  const bridge = new Bridge({
    workspace: config.id,
    workspaceCommand: host.workspaceCommand,
    conversations,
    agents,
    signIn: new SignIn({
      agents,
      conversations,
      settings: agentSettings,
      logger: logger.child({ component: "sign-in" }),
    }),
    schedules,
    delegations,
    questions,
    chats,
    publicUrl: host.webApp.publicUrl,
    browserAuth: host.browserAuth,
    logger: logger.child({ component: "bridge" }),
  });
  // Stopped first, so that what a stop cuts short goes on after it.
  resources.push(scheduledRuns, delegations);

  const connected = new Set<MessagingChannel>();
  // One after another, each with the address of its own time, so that none puts an older one back.
  let announced = Promise.resolve();
  const announce = (): void => {
    announced = announced.then(async () => {
      const url = host.webApp.publicUrl();
      // While there is no address, the messengers keep the last one.
      if (url === undefined && host.webApp.exists) return;
      for (const channel of connected) await channel.webAppAt?.(url);
    });
  };
  /** What the last stop cut short in a messenger's chats goes on: scheduled runs first, and then all the rest. */
  const goOn = async (connector: string): Promise<void> => {
    // What could not be written keeps nothing else from going on.
    const failed = (error: unknown): void => {
      if (!host.ending.aborted) logger.error("Could not go on after a restart", error);
    };
    await turns.resume(connector, mayGoOn).catch(failed);
    if (host.ending.aborted) return;
    await scheduledRuns.start(connector).catch(failed);
    if (host.ending.aborted) return;
    delegations.start(connector);
  };
  const problems = new Map<string, string>();
  const connect = async (channel: MessagingChannel): Promise<void> => {
    try {
      await unlessAborted(host.ending, channel.start(bridge, host.ending));
    } catch (error) {
      if (!host.ending.aborted) {
        logger.error("A bot could not connect", error, { connector: channel.name });
        problems.set(channel.name, errorMessage(error));
      }
      throw error;
    }
    connected.add(channel);
    announce();
    void goOn(channel.name);
  };
  host.ending.throwIfAborted();
  // A messenger whose bot was taken away has nothing to wait for: what is left there ends.
  for (const name of connectorNames) if (!connectors.has(name)) void goOn(name);
  if (host.botMade !== undefined) for (const channel of channels) channel.onBotMade?.(host.botMade);
  await Promise.any(channels.map(connect)).catch(() => {
    host.ending.throwIfAborted();
    const reasons = [...problems].map(([name, why]) => `${connectorDisplayName(name)}: ${why}`);
    throw new BridgeError(reasons.join("\n"), "NO_BOT_CONNECTED");
  });
  return { channels, conversations, controller, schedules, problems, announce };
}

/** Beside the events, where the agents read both. Up to 0.6 it was beside Wirebot's own files. */
async function chatsFile(data: string): Promise<string> {
  const path = join(eventsDirectory(data), "chats.json");
  await ensureDirectory(eventsDirectory(data));
  await rename(join(data, "chats.json"), path).catch(() => undefined);
  return path;
}

/**
 * The messengers' own APIs and the supervisor of the agents' services, before
 * any agent starts: what agents are told of them, each one's process gets at
 * its start. A messenger whose API could not listen is left out of it.
 */
async function startNativeAccess(
  config: WorkspaceConfig,
  logger: Logger,
  resources: Stoppable[],
): Promise<Readonly<Record<string, string>>> {
  const apiLogger = logger.child({ component: "native-api" });
  const apis = serveNativeApis(nativeApis(config), config.port, apiLogger);
  resources.push(apis);
  const environment = { ...agentEnvironment(config, apis.listening), ...config.environment };
  const services = await Services.start(
    config.dataDirectory,
    config.isolating,
    environment,
    logger.child({ component: "services" }),
  );
  if (services === undefined) return environment;
  resources.push(services);
  return { ...environment, SVDIR: services.directory };
}

/**
 * The agents a workspace runs, with their homes and shared skills in place;
 * each one's process gets `environment` besides its own.
 */
export async function createAgents(
  config: WorkspaceConfig,
  logger: Logger,
  environment: Readonly<Record<string, string>>,
): Promise<Agents> {
  const { workspace, shared } = config;
  const skills = join(config.dataDirectory, "shared", "skills");
  await Promise.all([workspace, skills].map(ensureDirectory));
  return await Agents.create(
    {
      workspace,
      home: config.agentHome,
      stay: config.agentsStay,
      enabled: config.agents,
      container: config.container,
      shared,
      environment,
      isolating: config.isolating,
    },
    logger.child({ component: "agents" }),
  );
}

const connectorNames = ["telegram", "slack", "discord"] satisfies (keyof Messengers)[];

function createChannels(
  config: WorkspaceConfig,
  chatSettings: AgentSettings | undefined,
  logger: Logger,
): MessagingChannel[] {
  const { attachments } = config;
  const journal = (name: string): Journal =>
    new Journal(
      join(eventsDirectory(config.dataDirectory), `${name}.jsonl`),
      logger.child({ component: `${name}-journal` }),
    );
  const channels: MessagingChannel[] = [];
  if (config.telegram !== undefined) {
    channels.push(
      new TelegramChannel(
        config.telegram.botToken,
        config.telegramApiBase,
        config.telegram.allowedUserIds,
        config.telegramPollTimeout,
        attachments,
        journal("telegram"),
        logger.child({ component: "telegram" }),
      ),
    );
  }
  if (config.slack !== undefined) {
    channels.push(
      new SlackChannel(
        config.slack,
        attachments,
        journal("slack"),
        logger.child({ component: "slack" }),
        chatSettings,
      ),
    );
  }
  if (config.discord !== undefined) {
    channels.push(
      new DiscordChannel(
        config.discord,
        attachments,
        journal("discord"),
        logger.child({ component: "discord" }),
        chatSettings,
      ),
    );
  }
  return channels;
}

/** Stop the last started first. */
export async function stopAll(resources: readonly Stoppable[], logger: Logger): Promise<void> {
  for (const resource of resources.toReversed()) {
    try {
      await resource.stop();
    } catch (error) {
      logger.error("Shutdown step failed", error);
    }
  }
}
