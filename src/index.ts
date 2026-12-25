import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Agents } from "./agents/registry.js";
import { AgentSettings } from "./agents/settings.js";
import type { SharedResources } from "./agents/shared.js";
import { ScheduledRunsEngine } from "./automations/engine.js";
import { Schedules } from "./automations/schedules.js";
import { AutomationStore } from "./automations/store.js";
import { automationTool } from "./automations/tool.js";
import { DiscordChannel } from "./channels/discord/channel.js";
import { SlackChannel } from "./channels/slack/channel.js";
import { TelegramChannel } from "./channels/telegram/channel.js";
import { type AppConfig, loadAppConfig } from "./config/env.js";
import { Delegations } from "./conversation/delegation.js";
import { delegationTools } from "./conversation/delegation-tools.js";
import { messagingTools } from "./conversation/messaging.js";
import { Conversations } from "./conversation/service.js";
import { SessionRecords } from "./conversation/session-records.js";
import { Sessions } from "./conversation/sessions.js";
import { Tasks } from "./conversation/tasks.js";
import { conversationTools } from "./conversation/tools.js";
import { Transcripts } from "./conversation/transcript.js";
import { Bridge } from "./core/bridge.js";
import type { MessagingChannel } from "./core/channel.js";
import { Chats } from "./core/chats.js";
import { ConversationStore } from "./core/conversation-store.js";
import { Questions } from "./core/questions.js";
import { WirebotSettingsStore } from "./core/settings-store.js";
import { SignIn } from "./core/sign-in.js";
import { WirebotMcpServer } from "./mcp/server.js";
import { BrowserAuth } from "./miniapp/browser-auth.js";
import { MiniAppController } from "./miniapp/controller.js";
import { MiniAppServer } from "./miniapp/server.js";
import { QuickTunnel } from "./miniapp/tunnel.js";
import { deferred } from "./shared/async.js";
import { errorMessage } from "./shared/errors.js";
import { ensureDirectory } from "./shared/fs.js";
import { Logger } from "./shared/logger.js";
import { wirebotVersion } from "./shared/version.js";

interface Stoppable {
  stop(): Promise<void>;
}

/** A started Wirebot: its parts, and how to stop it. */
export interface Wirebot {
  readonly conversations: Conversations;
  readonly controller: MiniAppController;
  stop(): Promise<void>;
}

/** The chats' connectors; where there is no web app, they show the settings in the chat. */
export type ChannelFactory = (
  config: AppConfig,
  chatSettings: AgentSettings | undefined,
  logger: Logger,
) => MessagingChannel[];

export async function runWirebot(): Promise<void> {
  const config = loadAppConfig();
  if (config.telegram === undefined && config.slack === undefined && config.discord === undefined) {
    throw new Error(
      "Configure at least one connector: Telegram (TELEGRAM_BOT_TOKEN + TELEGRAM_ALLOWED_USER_IDS), Slack (SLACK_BOT_TOKEN + SLACK_APP_TOKEN + SLACK_ALLOWED_USER_IDS), or Discord (DISCORD_BOT_TOKEN + DISCORD_ALLOWED_USER_IDS)",
    );
  }
  const logger = new Logger(config.logLevel, { service: "wirebot" });
  const shutdown = shutdownSignal(logger);
  try {
    const wirebot = await startWirebot(config, logger);
    await shutdown.promise;
    await wirebot.stop();
  } catch (error) {
    logger.error("Wirebot failed", error);
    throw error;
  } finally {
    shutdown.dispose();
  }
}

export async function startWirebot(
  config: AppConfig,
  logger: Logger,
  channelsFor: ChannelFactory = createChannels,
): Promise<Wirebot> {
  const data = config.dataDirectory;
  const outboundDirectory = join(data, "outbound");
  const resources: Stoppable[] = [];
  const stop = async (): Promise<void> => await stopAll(resources, logger);

  try {
    await ensureDirectory(outboundDirectory);
    const agents = await createAgents(config, logger);
    resources.push(agents);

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
    await Promise.all(
      [store, settings, automations, records, tasks].map(async (stored) => await stored.load()),
    );

    const mcp = new WirebotMcpServer(logger.child({ component: "mcp" }));
    resources.push(mcp);
    const transcripts = new Transcripts(join(data, "transcripts"));
    const sessions = new Sessions({
      agents,
      tools: mcp,
      transcripts,
      records,
      settings: () => settings.read(),
      workspace: config.workspace,
      outboundDirectory,
      container: config.container,
      logger: logger.child({ component: "sessions" }),
    });
    const conversations = new Conversations({
      agents,
      sessions,
      store,
      transcripts,
      settings: () => settings.read(),
      transcriber: agents.transcriber(),
      logger: logger.child({ component: "conversations" }),
    });

    const authChannels = new Map<string, MessagingChannel>();
    const browserAuth = new BrowserAuth(
      (owner) => authChannels.get(owner.provider)?.isAuthorizedAdmin?.(owner) ?? false,
    );
    const agentSettings = new AgentSettings(agents, settings);
    const controller = new MiniAppController({
      agents,
      settings: agentSettings,
      store: settings,
      conversations,
      sessions,
    });
    // The same HTTP application serves browsers and the Telegram Mini App.
    const miniApp = new MiniAppServer({
      host: config.host,
      port: config.port,
      browserAuth,
      ...(config.telegram === undefined ? {} : { telegramAuth: config.telegram }),
      controller,
      logger: logger.child({ component: "miniapp" }),
      ...(config.assetsDirectory === undefined ? {} : { assetDirectory: config.assetsDirectory }),
    });
    resources.push(miniApp);
    await miniApp.start();

    const tunnel = await startTunnel(config, logger, resources);
    const publicUrl = (): string | undefined => config.publicUrl ?? tunnel?.url;
    // Without the web app, Slack and Discord show the settings in the chat.
    const channels = channelsFor(
      config,
      config.publicUrl === undefined && tunnel === undefined ? agentSettings : undefined,
      logger,
    );
    for (const channel of channels) authChannels.set(channel.name, channel);
    const chats = new Chats(
      join(data, "chats.json"),
      channels,
      logger.child({ component: "chats" }),
    );
    await chats.load();

    const scheduledRuns = new ScheduledRunsEngine({
      store: automations,
      conversations,
      channels,
      workspace: config.workspace,
      logger: logger.child({ component: "scheduled-runs" }),
    });
    const schedules = new Schedules({ store: automations, conversations, channels, chats });
    miniApp.setScheduledRuns(schedules);
    const questions = new Questions();
    const delegations = new Delegations({
      agents,
      sessions,
      conversations,
      transcripts,
      tasks,
      chats,
      questions,
      startingOptions: (agent) => settings.read().agentOptions[agent] ?? {},
      logger: logger.child({ component: "delegation" }),
    });
    mcp.start([
      ...conversationTools(transcripts),
      ...delegationTools(delegations, agents.list()),
      ...messagingTools({
        chats,
        transcripts,
        workspace: config.workspace,
        outboundDirectory,
        logger: logger.child({ component: "messaging" }),
      }),
      automationTool(schedules),
    ]);

    const bridge = new Bridge({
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
      publicUrl,
      browserAuth,
      logger: logger.child({ component: "bridge" }),
    });
    for (const channel of channels) {
      resources.push(channel);
      await channel.start(bridge);
    }
    const announce = async (url: string | undefined): Promise<void> => {
      for (const channel of channels) await channel.webAppAt?.(url);
    };
    tunnel?.onChange((url) => {
      // While there is no address, the messengers keep the last one.
      if (url !== undefined) void announce(url);
    });
    await announce(publicUrl());
    resources.push(scheduledRuns);
    await scheduledRuns.start();
    // Stopped first: a task that a shutdown cuts short goes on after it.
    resources.push(delegations);
    delegations.start();

    logger.info("Wirebot is ready", {
      version: wirebotVersion,
      agents: agents.list().map((agent) => agent.id),
      workspace: config.workspace,
      webApp: `${publicUrl() ?? `${config.host}:${config.port}`}/app`,
      channels: channels.map((channel) => channel.name),
    });
    return { conversations, controller, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** The agents this Wirebot runs, with their homes and shared skills in place. */
export async function createAgents(config: AppConfig, logger: Logger): Promise<Agents> {
  const data = config.dataDirectory;
  await Promise.all([data, config.workspace, join(data, "shared")].map(ensureDirectory));
  return await Agents.create(
    {
      dataDirectory: data,
      workspace: config.workspace,
      toolchainsDirectory: config.toolchainsDirectory ?? join(data, "toolchains"),
      agentsDirectory: config.agentsDirectory,
      enabled: config.agents,
      container: config.container,
      shared: sharedResources(config),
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
  };
}

function createChannels(
  config: AppConfig,
  chatSettings: AgentSettings | undefined,
  logger: Logger,
): MessagingChannel[] {
  const attachments = join(config.workspace, ".wirebot", "attachments");
  const channels: MessagingChannel[] = [];
  if (config.telegram !== undefined) {
    channels.push(
      new TelegramChannel(
        config.telegram.botToken,
        config.telegramApiBase,
        config.telegram.allowedUserIds,
        config.telegramPollTimeout,
        attachments,
        logger.child({ component: "telegram" }),
      ),
    );
  }
  if (config.slack !== undefined) {
    channels.push(
      new SlackChannel(
        config.slack,
        attachments,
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
        logger.child({ component: "discord" }),
        chatSettings,
      ),
    );
  }
  return channels;
}

/** A quick tunnel to the web app, where it has no address of its own; one that is down is opened again. */
async function startTunnel(
  config: AppConfig,
  logger: Logger,
  resources: Stoppable[],
): Promise<QuickTunnel | undefined> {
  if (config.publicUrl !== undefined || config.tunnelMode !== "auto") return undefined;
  const tunnel = new QuickTunnel({
    host: config.host,
    port: config.port,
    logger: logger.child({ component: "tunnel" }),
  });
  try {
    await tunnel.start();
    resources.push(tunnel);
    return tunnel;
  } catch (error) {
    logger.warn(
      "The quick tunnel failed to start and no PUBLIC_URL is set; browser sign-in links are unavailable. Set PUBLIC_URL, install cloudflared, or check outbound network access to Cloudflare.",
      { error: errorMessage(error) },
    );
    return undefined;
  }
}

function shutdownSignal(logger: Logger): {
  readonly promise: Promise<void>;
  readonly dispose: () => void;
} {
  const shutdown = deferred<void>();
  const handle = (signal: NodeJS.Signals): void => {
    dispose();
    logger.info("Shutting down", { signal });
    shutdown.resolve();
  };
  const dispose = (): void => {
    process.off("SIGINT", handle);
    process.off("SIGTERM", handle);
  };
  process.once("SIGINT", handle);
  process.once("SIGTERM", handle);
  return { promise: shutdown.promise, dispose };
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
