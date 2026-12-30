import { type AppConfig, loadAppConfig } from "./config/env.js";
import type { Conversations } from "./conversation/service.js";
import type { MiniAppController } from "./miniapp/controller.js";
import { MiniAppServer } from "./miniapp/server.js";
import { QuickTunnel } from "./miniapp/tunnel.js";
import { aborted } from "./shared/async.js";
import { errorMessage } from "./shared/errors.js";
import { Logger } from "./shared/logger.js";
import { closeOwnMemory } from "./shared/own-memory.js";
import { wirebotVersion } from "./shared/version.js";
import { type ChannelFactory, type Stoppable, stopAll } from "./workspaces/workspace.js";
import { restartStatus, Workspaces } from "./workspaces/workspaces.js";

/** A started Wirebot: parts of its main workspace, and how to stop it. */
export interface Wirebot {
  readonly conversations: Conversations;
  readonly controller: MiniAppController;
  stop(): Promise<void>;
}

/** How long a stop may take: a messenger that does not answer must not hold up the next start. */
const longestStopMs = 30_000;
/** How long what is being written has after it, whatever else a messenger's library goes on with. */
const lastWritesMs = 1_000;

/** Run Wirebot until it is to end, and return the status to end with. */
export async function runWirebot(): Promise<number> {
  const config = loadAppConfig();
  if (config.telegram === undefined && config.slack === undefined && config.discord === undefined) {
    throw new Error(
      "Configure at least one connector: Telegram (TELEGRAM_BOT_TOKEN + TELEGRAM_ALLOWED_USER_IDS), Slack (SLACK_BOT_TOKEN + SLACK_APP_TOKEN + SLACK_ALLOWED_USER_IDS), or Discord (DISCORD_BOT_TOKEN + DISCORD_ALLOWED_USER_IDS)",
    );
  }
  if (config.container) closeOwnMemory();
  const logger = new Logger(config.logLevel, { service: "wirebot" });
  const ending = new AbortController();
  const dispose = endAtSignal(ending, logger);
  const status = (): number => (ending.signal.reason === restartStatus ? restartStatus : 0);
  void aborted(ending.signal).then(() => exitWithin(longestStopMs, status()));
  try {
    const wirebot = await startWirebot(config, logger, ending);
    await aborted(ending.signal);
    await wirebot.stop();
  } catch (error) {
    // Told to end while it started, it has not failed.
    if (error !== ending.signal.reason) {
      logger.error("Wirebot failed", error);
      exitWithin(lastWritesMs, 1);
      throw error;
    }
  } finally {
    dispose();
  }
  exitWithin(lastWritesMs, status());
  return status();
}

function exitWithin(ms: number, status: number): void {
  setTimeout(() => process.exit(status), ms).unref();
}

/**
 * Start all workspaces and the web app they share. `ending` ends the start,
 * and is aborted when they have to be started again (`restartStatus`);
 * `channelsFor` makes other connectors than the messengers'.
 */
export async function startWirebot(
  config: AppConfig,
  logger: Logger,
  ending: AbortController,
  channelsFor?: ChannelFactory,
): Promise<Wirebot> {
  const resources: Stoppable[] = [];
  const stop = async (): Promise<void> => await stopAll(resources, logger);
  try {
    const workspaces = new Workspaces(config, logger, ending, channelsFor);
    await workspaces.load();
    // The same HTTP application serves browsers and the Telegram Mini App.
    const miniApp = new MiniAppServer({
      host: config.host,
      port: config.port,
      workspaces,
      logger: logger.child({ component: "miniapp" }),
      ...(config.assetsDirectory === undefined ? {} : { assetDirectory: config.assetsDirectory }),
    });
    resources.push(miniApp);
    await miniApp.start();
    const tunnel = await startTunnel(config, logger, resources);
    const publicUrl = (): string | undefined => config.publicUrl ?? tunnel?.url;
    tunnel?.onChange(() => workspaces.announce());
    resources.push(workspaces);
    const exists = config.publicUrl !== undefined || tunnel !== undefined;
    const { conversations, controller } = await workspaces.start({ publicUrl, exists });
    logger.info("Wirebot is ready", {
      version: wirebotVersion,
      workspace: config.workspace,
      webApp: `${publicUrl() ?? `${config.host}:${config.port}`}/app`,
      workspaces: workspaces.list().map(({ id }) => id),
    });
    return { conversations, controller, stop };
  } catch (error) {
    await stop();
    throw error;
  }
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

/** End Wirebot when the system asks for it; a second time ends it at once. Returns what undoes this. */
function endAtSignal(ending: AbortController, logger: Logger): () => void {
  const handle = (signal: NodeJS.Signals): void => {
    dispose();
    logger.info("Shutting down", { signal });
    ending.abort();
  };
  const dispose = (): void => {
    process.off("SIGINT", handle);
    process.off("SIGTERM", handle);
  };
  process.once("SIGINT", handle);
  process.once("SIGTERM", handle);
  return dispose;
}
