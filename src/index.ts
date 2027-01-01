import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Agents } from "./agents/registry.js";
import { AgentSettings } from "./agents/settings.js";
import type { SharedResources } from "./agents/shared.js";
import { RunMessages } from "./automations/answer.js";
import { ScheduledRunsEngine } from "./automations/engine.js";
import { isAllowed, Schedules } from "./automations/schedules.js";
import { AutomationStore } from "./automations/store.js";
import { automationTool } from "./automations/tool.js";
import { untilAnswered } from "./channels/connect.js";
import { DiscordChannel } from "./channels/discord/channel.js";
import { Journal } from "./channels/journal.js";
import { SlackChannel } from "./channels/slack/channel.js";
import { TelegramChannel } from "./channels/telegram/channel.js";
import { type AccessConfig, type AppConfig, loadAppConfig } from "./config/env.js";
import { Delegations } from "./conversation/delegation.js";
import { delegationTools } from "./conversation/delegation-tools.js";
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
import { agentEnvironment, eventsDirectory, nativeApis } from "./native/apis.js";
import { serveNativeApis } from "./native/server.js";
import { Services } from "./native/services.js";
import { keptApart, ownFolders } from "./shared/apart.js";
import { aborted, unlessAborted } from "./shared/async.js";
import { ensureDirectory } from "./shared/fs.js";
import { Logger } from "./shared/logger.js";
import { closeOwnMemory } from "./shared/own-memory.js";
import { wirebotVersion } from "./shared/version.js";
import type { Database } from "./storage/database.js";
import { openStorage, ownFolder } from "./storage/schema.js";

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

/** The chats' connectors; where there is no web app, they show the settings in the chat. */
export type ChannelFactory = (
  config: AppConfig,
  access: Access,
  chatSettings: AgentSettings | undefined,
  logger: Logger,
) => MessagingChannel[];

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
    const { environment, services } = await prepareNativeAccess(config, logger, resources);
    const agents = await createAgents(config, logger, environment);
    resources.push(agents);

    const store = new ConversationStore(storage);
    const settings = new WirebotSettingsStore(storage);
    const access = new Access(storage, settings, configuredAccess(config, logger));
    const keeping = await keptApart(config.container, ownFolder(data));
    if (keeping !== "whole") logger.warn(unguardedTexts[keeping]);
    const automations = new AutomationStore(storage);
    const records = new SessionRecords(storage);
    const tasks = new Tasks(storage);
    const turns = new Turns(storage);
    const transcripts = new Transcripts(storage, join(data, "records"));

    const mcp = new WirebotMcpServer(logger.child({ component: "mcp" }));
    resources.push(mcp);
    // The connectors, by name, once they are made below.
    const connectors = new Map<string, MessagingChannel>();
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

    const agentSettings = new AgentSettings(agents, settings);
    const controller = new MiniAppController({
      agents,
      settings: agentSettings,
      store: settings,
      conversations,
      sessions,
    });
    const tunnel = quickTunnel(config, logger);
    const publicUrl = (): string | undefined => config.publicUrl ?? tunnel?.url;
    const hasPublicUrl = config.publicUrl !== undefined || tunnel !== undefined;
    // Without the web app, Slack and Discord show the settings in the chat.
    const channels = channelsFor(config, access, hasPublicUrl ? undefined : agentSettings, logger);
    for (const channel of channels) connectors.set(channel.name, channel);
    const chats = new Chats(storage, channels, logger.child({ component: "chats" }));

    const runMessages = new RunMessages({
      channels,
      transcripts,
      workspace: config.workspace,
      outboundDirectory,
      logger: logger.child({ component: "scheduled-runs" }),
    });
    const mayGoOn = async (
      person: ProviderReference,
      target: ProviderReference,
    ): Promise<boolean> =>
      await untilAnswered(
        async () => await isAllowed(channels, person, target),
        () => false,
        ending,
        logger,
      );
    const scheduledRuns = new ScheduledRunsEngine({
      storage,
      store: automations,
      conversations,
      turns,
      mayGoOn,
      messages: runMessages,
      workspace: config.workspace,
      logger: logger.child({ component: "scheduled-runs" }),
    });
    const schedules = new Schedules({ store: automations, conversations, channels, chats });
    const questions = new Questions();
    const delegations = new Delegations({
      storage,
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
    mcp.start([
      ...delegationTools(delegations, agents),
      automationTool(schedules),
      chatsTool(chats),
    ]);

    const connected = new Map<string, MessagingChannel>();
    const browserAuth = new BrowserAuth((person) => access.isOwner(person));
    // The same HTTP application serves browsers and the Telegram Mini App.
    const miniApp = new MiniAppServer({
      host: config.host,
      port: config.port,
      browserAuth,
      telegram:
        config.telegram === undefined
          ? undefined
          : { botToken: config.telegram.botToken, owner: config.telegram.access.owner },
      controller,
      access: new AccessController({
        access,
        channels,
        isConnected: (messenger) => connected.has(messenger),
        keeping,
        logger: logger.child({ component: "access" }),
      }),
      schedules,
      logger: logger.child({ component: "miniapp" }),
      ...(config.assetsDirectory === undefined ? {} : { assetDirectory: config.assetsDirectory }),
    });
    const bridge = new Bridge({
      conversations,
      agents,
      signIn: new SignIn({
        agents,
        conversations,
        settings: agentSettings,
        access,
        logger: logger.child({ component: "sign-in" }),
      }),
      schedules,
      delegations,
      questions,
      chats,
      access,
      publicUrl,
      browserAuth,
      logger: logger.child({ component: "bridge" }),
    });
    // Schedules and tasks are stopped first, so that what a stop cuts short goes on after it.
    resources.push(...(tunnel === undefined ? [] : [tunnel]), ...channels);
    // And the web app last of all: an agent that outlived it could take its port, and hear what its pages say.
    resources.unshift(miniApp);
    resources.push(scheduledRuns, delegations);

    await miniApp.start();
    // No sooner: whoever has the web app's port first is taken for it, and is told its links.
    services?.start();
    if (tunnel !== undefined) await unlessAborted(ending, tunnel.start());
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
    tunnel?.onChange(announce);
    /** What the last stop cut short in a messenger's chats goes on: scheduled runs first, and then all the rest. */
    const goOn = (connector: string): void => {
      const cutShort = turns.cutShort.filter((turn) => turn.connector === connector);
      delegations.start(connector, scheduledRuns.start(connector, cutShort));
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

const unguardedTexts = {
  none: "Nothing keeps the agents from Wirebot's own data here: whoever may write to the bot can have an agent change the settings, and whom it lets in. Wirebot's Docker image on Linux 5.19 or newer prevents it.",
  erasable:
    "Linux before 6.2 cannot keep the agents from emptying Wirebot's own files: whoever may write to the bot can have an agent lose its settings, or the latest change of them. They cannot be changed otherwise.",
};

/** What the configuration says of each messenger's people. Where it names no owner, the log says whom it is read to mean. */
function configuredAccess(config: AppConfig, logger: Logger): ReadonlyMap<string, AccessConfig> {
  const configured = new Map<string, AccessConfig>();
  for (const messenger of connectorNames) {
    const access = config[messenger]?.access;
    if (access === undefined) continue;
    configured.set(messenger, access);
    if (access.namesOwner) continue;
    const variable = `${messenger.toUpperCase()}_OWNER_ID`;
    logger.warn(
      access.owner === undefined
        ? `Nobody can reach Wirebot's settings: set ${variable} to your own ID`
        : `${variable} is not set: the first of the people allowed before is taken for the owner`,
      { messenger, owner: access.owner },
    );
  }
  return configured;
}

/**
 * The messengers' own APIs, and the supervisor of the agents' services, to be
 * started: what agents are told of them, each one's process gets at its start.
 * A messenger whose API could not listen is left out of it.
 */
async function prepareNativeAccess(
  config: AppConfig,
  logger: Logger,
  resources: Stoppable[],
): Promise<Readonly<{ environment: Readonly<Record<string, string>>; services?: Services }>> {
  const apiLogger = logger.child({ component: "native-api" });
  const apis = serveNativeApis(nativeApis(config), config.port, apiLogger);
  resources.push(apis);
  const environment = agentEnvironment(config, apis.listening);
  const services = await Services.prepare(
    config.dataDirectory,
    environment,
    config.container,
    logger.child({ component: "services" }),
  );
  if (services === undefined) return { environment };
  resources.push(services);
  return { environment: { ...environment, SVDIR: services.directory }, services };
}

/**
 * The agents this Wirebot runs, with their homes and shared skills in place;
 * each one's process gets `environment` besides its own.
 */
export async function createAgents(
  config: AppConfig,
  logger: Logger,
  environment: Readonly<Record<string, string>>,
): Promise<Agents> {
  const data = config.dataDirectory;
  await Promise.all([data, config.workspace, join(data, "shared")].map(ensureDirectory));
  return await Agents.create(
    {
      dataDirectory: data,
      workspace: config.workspace,
      enabled: config.agents,
      container: config.container,
      shared: sharedResources(config),
      environment,
    },
    logger.child({ component: "agents" }),
  );
}

/**
 * The skills and instructions every agent shares. Wirebot's own skills come
 * with the image or the source checkout; a compiled binary has none.
 */
function sharedResources(config: AppConfig): SharedResources {
  const builtIn =
    config.skillsDirectory ??
    (typeof WIREBOT_COMPILED === "undefined"
      ? fileURLToPath(new URL("../capabilities/skills", import.meta.url))
      : undefined);
  return {
    builtInSkills: builtIn,
    skills: join(config.dataDirectory, "shared", "skills"),
    instructions: join(config.dataDirectory, "shared", "AGENTS.md"),
    closed: ownFolders(config.dataDirectory),
  };
}

function createChannels(
  config: AppConfig,
  access: Access,
  chatSettings: AgentSettings | undefined,
  logger: Logger,
): MessagingChannel[] {
  const attachments = join(config.workspace, ".wirebot", "attachments");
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
        access.for("telegram"),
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
        access.for("slack"),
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
        access.for("discord"),
        attachments,
        journal("discord"),
        logger.child({ component: "discord" }),
        chatSettings,
      ),
    );
  }
  return channels;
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
