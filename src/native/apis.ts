/**
 * The messengers' own APIs as agents reach them: each connected messenger's
 * on a port of 127.0.0.1 of its own, with a local token that Wirebot swaps
 * for the bot's. A port that is taken leaves that messenger's API out, and
 * Wirebot runs on without it.
 */
import { join } from "node:path";
import type { AppConfig } from "../config/env.js";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { discordApi } from "./discord.js";
import { slackApi } from "./slack.js";
import { telegramApi } from "./telegram.js";

export interface NativeApi {
  readonly messenger: "telegram" | "slack" | "discord";
  readonly port: number;
  /** What agents are told of it: its address and the local token. */
  readonly environment: Readonly<Record<string, string>>;
  /** Passes a request on with the real token, or refuses it as the messenger would. */
  readonly answer: (request: Request) => Promise<Response>;
}

/** Where each messenger's journal of events is. */
export function eventsDirectory(dataDirectory: string): string {
  return join(dataDirectory, "events");
}

/**
 * Serve Telegram's on the configured port, Slack's on the next and Discord's
 * on the one after. `environment` is what every agent's process and every
 * service gets: where the events are, and the address and local token of each
 * API that listens. The real tokens are not in it.
 */
export function startNativeApis(config: AppConfig, logger: Logger) {
  const { telegram, slack, discord, apiPort } = config;
  const environment = { WIREBOT_EVENTS: eventsDirectory(config.dataDirectory) };
  const servers = [
    telegram && telegramApi(telegram.botToken, telegram.apiBase, apiPort),
    slack && slackApi(slack.botToken, apiPort + 1),
    discord && discordApi(discord.botToken, apiPort + 2),
  ].flatMap((api) => {
    if (api === undefined) return [];
    const { messenger, port } = api;
    try {
      // The web app starts after these and must find its port free.
      if (port === config.port) {
        throw new Error("it is the web app's port (PORT): move these with WIREBOT_API_PORT");
      }
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port,
        // The messenger refuses what is too large for it; Wirebot holds none of it.
        maxRequestBodySize: Number.MAX_SAFE_INTEGER,
        // A long poll waits up to 50 seconds for its answer.
        idleTimeout: 0,
        fetch: api.answer,
      });
      Object.assign(environment, api.environment);
      logger.info("The messenger's API listens for agents", { messenger, port });
      return [server];
    } catch (error) {
      logger.warn("The messenger's API for agents could not listen; agents go without it", {
        messenger,
        port,
        error: errorMessage(error),
      });
      return [];
    }
  });
  return {
    environment: environment as Readonly<Record<string, string>>,
    // Long polls and downloads under way end with Wirebot.
    stop: async (): Promise<void> => {
      await Promise.all(servers.map(async (server) => await server.stop(true)));
    },
  };
}
