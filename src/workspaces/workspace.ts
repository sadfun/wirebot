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
import { DiscordChannel } from "../channels/discord/channel.js";
import { Journal } from "../channels/journal.js";
import { SlackChannel } from "../channels/slack/channel.js";
import { TelegramChannel } from "../channels/telegram/channel.js";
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
import type { Inbox, MadeBot, MessagingChannel } from "../core/channel.js";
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
import { deferred } from "../shared/async.js";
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

export interface Workspace extends Stoppable {
  readonly channels: readonly MessagingChannel[];
  readonly conversations: Conversations;
  readonly controller: MiniAppController;
  readonly schedules: Schedules;
  /** The web app moved: tell the messengers that keep a button to it. */
  announce(url: string | undefined): Promise<void>;
}

/** Start a workspace; `stopping` gives it up on the way. */
export async function startWorkspace(
  config: WorkspaceConfig,
  host: WorkspaceHost,
  logger: Logger,
  stopping: AbortSignal,
  channelsFor: ChannelFactory = createChannels,
): Promise<Workspace> {
  const data = config.dataDirectory;
  const outboundDirectory = join(data, "outbound");
  const resources: Stoppable[] = [];
  const stop = async (): Promise<void> => await stopAll(resources, logger);

  try {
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
    await Promise.all(
      [store, settings, automations, records, tasks, turns].map(
        async (stored) => await stored.load(),
      ),
    );

    const mcp = new WirebotMcpServer(logger.child({ component: "mcp" }));
    resources.push(mcp);
    const transcripts = new Transcripts(join(data, "transcripts"));
    // The connectors, by name, once they are made below.
    const connected = new Map<string, MessagingChannel>();
    const sessions = new Sessions({
      agents,
      tools: mcp,
      transcripts,
      records,
      settings: () => settings.read(),
      chatIds: (origin) => connected.get(origin.connector)?.idsOf?.(origin.conversationKey),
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
    for (const channel of channels) connected.set(channel.name, channel);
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
    const delegations = new Delegations({
      agents,
      sessions,
      conversations,
      transcripts,
      tasks,
      turns,
      chats,
      channels,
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
    for (const channel of channels) {
      if (host.botMade !== undefined) channel.onBotMade?.(host.botMade);
      await started(channel, bridge, stopping);
    }
    const announce = async (url: string | undefined): Promise<void> => {
      for (const channel of channels) await channel.webAppAt?.(url);
    };
    await unlessStopped(announce(host.webApp.publicUrl()), stopping);
    // What the last stop cut short goes on: scheduled runs first, and then all the rest.
    const asking = turns.disallowed(async (person) => await isAllowed(channels, person));
    await turns.resume(await unlessStopped(asking, stopping));
    stopping.throwIfAborted();
    resources.push(scheduledRuns);
    await scheduledRuns.start();
    // Stopped first: a task that a shutdown cuts short goes on after it.
    resources.push(delegations);
    delegations.start();
    return { channels, conversations, controller, schedules, announce, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** Start a connector, which waits for its messenger for as long as there is no network. */
async function started(
  channel: MessagingChannel,
  inbox: Inbox,
  stopping: AbortSignal,
): Promise<void> {
  stopping.throwIfAborted();
  const starting = channel.start(inbox);
  try {
    await unlessStopped(starting, stopping);
  } catch (error) {
    // Given up on, it may get there all the same.
    void starting.then(async () => await channel.stop()).catch(() => undefined);
    throw error;
  }
}

/**
 * Wait for something that a messenger takes its time with, but no longer than
 * until the workspace is to stop. It goes on unheeded then, beside the next
 * start, so it must not write the workspace's files.
 */
async function unlessStopped<T>(work: Promise<T>, stopping: AbortSignal): Promise<T> {
  const { promise: stopped, reject } = deferred<never>();
  const stop = (): void => reject(stopping.reason);
  stopping.addEventListener("abort", stop, { once: true });
  try {
    const result = await Promise.race([work, stopped]);
    stopping.throwIfAborted();
    return result;
  } finally {
    stopping.removeEventListener("abort", stop);
  }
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
