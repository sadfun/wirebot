import { join } from "node:path";
import { Agents } from "./agents/registry.js";
import { AgentSettings } from "./agents/settings.js";
import { RunMessages } from "./automations/answer.js";
import { ScheduledRunsEngine } from "./automations/engine.js";
import { Schedules } from "./automations/schedules.js";
import { AutomationStore } from "./automations/store.js";
import { automationTool } from "./automations/tool.js";
import { untilAnswered } from "./channels/connect.js";
import { DiscordChannel } from "./channels/discord/channel.js";
import { Journal } from "./channels/journal.js";
import type { ChannelParts } from "./channels/parts.js";
import { SlackChannel } from "./channels/slack/channel.js";
import { TelegramChannel } from "./channels/telegram/channel.js";
import { type AppConfig, type BotConfig, loadAppConfig } from "./config/env.js";
import { Delegations } from "./conversation/delegation.js";
import { delegationTools } from "./conversation/delegation-tools.js";
import { sendTool } from "./conversation/send-tool.js";
import { Conversations } from "./conversation/service.js";
import { SessionRecords } from "./conversation/session-records.js";
import { Sessions } from "./conversation/sessions.js";
import { Tasks } from "./conversation/tasks.js";
import { Transcripts } from "./conversation/transcript.js";
import { Turns } from "./conversation/turns.js";
import { Access } from "./core/access.js";
import { Bridge } from "./core/bridge.js";
import type { MessagingChannel, ProviderReference } from "./core/channel.js";
import { Chats } from "./core/chats.js";
import { chatsTool } from "./core/chats-tool.js";
import { ConversationStore } from "./core/conversation-store.js";
import { Questions } from "./core/questions.js";
import { WirebotSettingsStore } from "./core/settings-store.js";
import { SignIn } from "./core/sign-in.js";
import { WirebotMcpServer } from "./mcp/server.js";
import { AccessController } from "./miniapp/access.js";
import { BrowserAuth } from "./miniapp/browser-auth.js";
import { MiniAppController } from "./miniapp/controller.js";
import { MiniAppServer } from "./miniapp/server.js";
import { QuickTunnel } from "./miniapp/tunnel.js";
import { eventsDirectory, startNativeApis } from "./native/apis.js";
import { startServices } from "./native/services.js";
import { aborted, unlessAborted } from "./shared/async.js";
import { ensureDirectory } from "./shared/fs.js";
import { Logger } from "./shared/logger.js";
import { closeOwnMemory } from "./shared/own-memory.js";
import { wirebotVersion } from "./shared/version.js";
import type { Database } from "./storage/database.js";
import { openStorage } from "./storage/schema.js";

interface Stoppable {
  stop(): Promise<void>;
}

/** A started Wirebot: its parts, and how to stop it. */
export interface Wirebot {
  /** What it keeps. Nothing else can open it while this one runs. */
  readonly storage: Database;
  readonly conversations: Conversations;
  readonly controller: MiniAppController;
  stop(): Promise<void>;
}

/** The chats' connectors, each of the parts that `parts` makes for it. */
export type ChannelFactory = (
  config: AppConfig,
  parts: (messenger: (typeof connectorNames)[number], config: BotConfig) => ChannelParts,
) => readonly MessagingChannel[];

/** How long a stop may take: a messenger that does not answer must not hold up the next start. */
const longestStopMs = 30_000;
/** How long what is being written has after it, whatever else a messenger's library goes on with. */
const lastWritesMs = 1_000;

/** Run Wirebot until the system ends it. */
export async function runWirebot(): Promise<void> {
  const config = loadAppConfig();
  if (config.telegram === undefined && config.slack === undefined && config.discord === undefined) {
    throw new Error(
      "Configure at least one connector: Telegram (TELEGRAM_BOT_TOKEN + TELEGRAM_OWNER_ID), Slack (SLACK_BOT_TOKEN + SLACK_APP_TOKEN + SLACK_OWNER_ID), or Discord (DISCORD_BOT_TOKEN + DISCORD_OWNER_ID)",
    );
  }
  if (config.container) closeOwnMemory();
  const logger = new Logger(config.logLevel, { service: "wirebot" });
  const ending = endedBySignal(logger);
  void aborted(ending).then(() => exitWithin(longestStopMs, 0));
  try {
    const wirebot = await startWirebot(config, logger, ending);
    await aborted(ending);
    await wirebot.stop();
  } catch (error) {
    // Told to end while it started, it has not failed.
    if (error !== ending.reason) {
      logger.error("Wirebot failed", error);
      exitWithin(lastWritesMs, 1);
      throw error;
    }
  }
  exitWithin(lastWritesMs, 0);
}

function exitWithin(ms: number, status: number): void {
  setTimeout(() => process.exit(status), ms).unref();
}

/**
 * Start Wirebot: over once a bot has connected. `ending` ends the start too;
 * `channelsFor` makes other connectors than the messengers'.
 */
export async function startWirebot(
  config: AppConfig,
  logger: Logger,
  ending: AbortSignal,
  channelsFor: ChannelFactory = createChannels,
): Promise<Wirebot> {
  const data = config.dataDirectory;
  const outboundDirectory = join(data, "outbound");
  const resources: Stoppable[] = [];
  const stop = async (): Promise<void> => await stopAll(resources, logger);

  try {
    await Promise.all([outboundDirectory, eventsDirectory(data)].map(ensureDirectory));
    // Closed by the end of the process: an answer on its way to a messenger is kept after the last stop.
    const storage = openStorage(data, logger.child({ component: "storage" }));
    // Before any agent starts: what agents are told of them, each one's process gets at its start.
    const apis = startNativeApis(config, logger.child({ component: "native-api" }));
    resources.push(apis);
    const services = await startServices(
      config,
      apis.environment,
      logger.child({ component: "services" }),
    );
    if (services !== undefined) resources.push(services);
    const agents = await Agents.create(
      config,
      { ...apis.environment, ...(services && { SVDIR: services.directory }) },
      logger.child({ component: "agents" }),
    );
    resources.push(agents);

    const store = new ConversationStore(storage);
    const settings = new WirebotSettingsStore(storage);
    const agentSettings = new AgentSettings(agents, settings);
    const tunnel = quickTunnel(config, logger);
    const publicUrl = (): string | undefined => config.publicUrl ?? tunnel?.url;
    const hasPublicUrl = config.publicUrl !== undefined || tunnel !== undefined;
    const channels = channelsFor(config, (name, { access }) => {
      if (!access.owner)
        logger.warn(`Set ${name.toUpperCase()}_OWNER_ID to manage Wirebot from ${name}`);
      return {
        access: new Access(name, access, settings, storage),
        attachmentDirectory: join(config.workspace, ".wirebot", "attachments"),
        journal: new Journal(
          join(eventsDirectory(data), `${name}.jsonl`),
          logger.child({ component: `${name}-journal` }),
        ),
        logger: logger.child({ component: name }),
      };
    });
    const connectors = new Map(channels.map((channel) => [channel.name, channel]));
    const chats = new Chats(storage, channels, logger.child({ component: "chats" }));

    const automations = new AutomationStore(storage);
    const records = new SessionRecords(storage);
    const tasks = new Tasks(storage);
    const turns = new Turns(storage);
    const transcripts = new Transcripts(storage, join(data, "records"));

    const mcp = new WirebotMcpServer(logger.child({ component: "mcp" }));
    resources.push(mcp);
    const sessions = new Sessions({
      storage,
      agents,
      tools: mcp,
      transcripts,
      records,
      settings: () => settings.read(),
      chatIds: (origin) => connectors.get(origin.connector)?.idsOf?.(origin.conversationKey),
      workspace: config.workspace,
      outboundDirectory,
      container: config.container,
      logger: logger.child({ component: "sessions" }),
    });
    const conversations = new Conversations({
      storage,
      agents,
      sessions,
      store,
      transcripts,
      turns,
      settings: () => settings.read(),
      transcriber: agents.transcriber(),
      logger: logger.child({ component: "conversations" }),
    });

    const controller = new MiniAppController({
      agents,
      settings: agentSettings,
      store: settings,
      conversations,
    });

    const runMessages = new RunMessages({
      storage,
      store: automations,
      turns,
      conversations,
      channels,
      transcripts,
      workspace: config.workspace,
      outboundDirectory,
      logger: logger.child({ component: "scheduled-runs" }),
    });
    const mayGoOn = (person: ProviderReference, chat: string) =>
      untilAnswered(
        async () => connectors.get(person.provider)?.letsIn(person, chat) ?? false,
        () => false,
        ending,
        logger,
      );
    const scheduledRuns = new ScheduledRunsEngine({
      store: automations,
      conversations,
      mayGoOn,
      messages: runMessages,
      workspace: config.workspace,
      logger: logger.child({ component: "scheduled-runs" }),
    });
    const schedules = new Schedules({ store: automations, conversations, chats });
    const questions = new Questions();
    const delegations = new Delegations({
      storage,
      agents,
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
    const sendOptions = { workspace: config.workspace, outboundDirectory };
    mcp.start(
      [...delegationTools(delegations, agents), automationTool(schedules), chatsTool(chats)],
      new Map(channels.map((channel) => [channel.name, sendTool(channel, sendOptions)])),
    );

    const connected = new Map<string, MessagingChannel>();
    const isOwner = ({ provider, id }: ProviderReference): boolean =>
      connectors.get(provider)?.access?.isOwner(id) === true;
    const browserAuth = new BrowserAuth(isOwner);
    // The same HTTP application serves browsers and the Telegram Mini App.
    const miniApp = new MiniAppServer({
      host: config.host,
      port: config.port,
      browserAuth,
      telegramBotToken: config.telegram?.botToken,
      controller,
      access: new AccessController(channels, config.container),
      schedules,
      logger: logger.child({ component: "miniapp" }),
      ...(config.assetsDirectory === undefined ? {} : { assetDirectory: config.assetsDirectory }),
    });
    const bridge = new Bridge({
      conversations,
      agents,
      settings: agentSettings,
      isOwner,
      signIn: new SignIn({
        agents,
        conversations,
        settings: agentSettings,
        isOwner,
        logger: logger.child({ component: "sign-in" }),
      }),
      schedules,
      delegations,
      questions,
      chats,
      publicUrl,
      browserAuth,
      logger: logger.child({ component: "bridge" }),
    });
    // Schedules are stopped first, so that what a stop cuts short goes on after it.
    resources.push(miniApp, ...(tunnel === undefined ? [] : [tunnel]), ...channels);
    resources.push(scheduledRuns);

    await miniApp.start();
    // One after another, each with the address of its own time, so that none puts an older one back.
    let announced = Promise.resolve();
    const announce = (): void => {
      announced = announced.then(async () => {
        const url = publicUrl();
        // While there is no address, the messengers keep the last one.
        if (url === undefined && hasPublicUrl) return;
        for (const channel of connected.values()) await channel.webAppAt?.(url);
      });
    };
    if (tunnel !== undefined) await unlessAborted(ending, tunnel.start(announce));
    /** What the last stop cut short in a messenger's chats goes on, and its schedules run. */
    const goOn = (connector: string): void => {
      delegations.start(connector);
      scheduledRuns.start(connector);
    };
    const connect = async (channel: MessagingChannel): Promise<void> => {
      try {
        await unlessAborted(ending, channel.start(bridge, ending));
      } catch (error) {
        if (!ending.aborted) {
          logger.error("A bot could not connect", error, { connector: channel.name });
        }
        throw error;
      }
      connected.set(channel.name, channel);
      announce();
      goOn(channel.name);
    };
    ending.throwIfAborted();
    // A messenger whose bot was taken away has nothing to wait for: what is left there ends.
    for (const name of connectorNames) if (!connectors.has(name)) goOn(name);
    // Each bot by itself, so that a messenger that is down, or refuses its bot, holds up no other.
    await Promise.any(channels.map(connect)).catch(() => {
      ending.throwIfAborted();
      throw new Error("No bot could connect");
    });

    logger.info("Wirebot is ready", {
      version: wirebotVersion,
      agents: agents.list().map((agent) => agent.id),
      workspace: config.workspace,
      webApp: `${publicUrl() ?? `${config.host}:${config.port}`}/app`,
      channels: [...connected.keys()],
    });
    return { storage, conversations, controller, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

const connectorNames = ["telegram", "slack", "discord"] satisfies (keyof AppConfig)[];

function createChannels(
  { telegram, slack, discord }: AppConfig,
  parts: Parameters<ChannelFactory>[1],
): readonly MessagingChannel[] {
  return [
    telegram && new TelegramChannel(telegram, parts("telegram", telegram)),
    slack && new SlackChannel(slack, parts("slack", slack)),
    discord && new DiscordChannel(discord, parts("discord", discord)),
  ].filter((channel) => channel !== undefined);
}

/** A quick tunnel to the web app, where it has no address of its own; one that is down is opened again. */
function quickTunnel(config: AppConfig, logger: Logger): QuickTunnel | undefined {
  if (config.publicUrl !== undefined || config.tunnelMode !== "auto") return undefined;
  if (!QuickTunnel.isInstalled()) {
    logger.warn(
      "No PUBLIC_URL is set and cloudflared, which would open a quick tunnel, is not installed: browser sign-in links are unavailable",
    );
    return undefined;
  }
  return new QuickTunnel({
    host: config.host,
    port: config.port,
    logger: logger.child({ component: "tunnel" }),
  });
}

/** Aborted when the system asks Wirebot to end; asked a second time, it ends at once. */
function endedBySignal(logger: Logger): AbortSignal {
  const ending = new AbortController();
  const signals = ["SIGINT", "SIGTERM"] as const;
  const end = (signal: NodeJS.Signals): void => {
    for (const name of signals) process.off(name, end);
    logger.info("Shutting down", { signal });
    ending.abort();
  };
  for (const name of signals) process.on(name, end);
  return ending.signal;
}

async function stopAll(resources: readonly Stoppable[], logger: Logger): Promise<void> {
  for (const resource of resources.toReversed()) {
    try {
      await resource.stop();
    } catch (error) {
      logger.error("Shutdown step failed", error);
    }
  }
}
