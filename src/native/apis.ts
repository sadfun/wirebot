/**
 * The messengers' own APIs as agents reach them: each connected messenger's
 * on a port of 127.0.0.1 of its own, with a local token that Wirebot swaps
 * for the bot's. What they are, and what agents are told of them, follows
 * from the configuration alone, so it is known before anything listens.
 */
import { join } from "node:path";
import type { AppConfig } from "../config/env.js";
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

/** Telegram's on the configured port, Slack's on the next and Discord's on the one after. */
export function nativeApis(config: AppConfig): readonly NativeApi[] {
  const { telegram, slack, discord, apiPort } = config;
  return [
    ...(telegram === undefined
      ? []
      : [telegramApi(telegram.botToken, config.telegramApiBase, apiPort)]),
    ...(slack === undefined ? [] : [slackApi(slack.botToken, apiPort + 1)]),
    ...(discord === undefined ? [] : [discordApi(discord.botToken, apiPort + 2)]),
  ];
}

/** Where each messenger's journal of events is. */
export function eventsDirectory(dataDirectory: string): string {
  return join(dataDirectory, "events");
}

/**
 * What every agent's process and every service gets: where the events are,
 * and each API's address and local token; by default those of every
 * connected messenger. The real tokens are not in it.
 */
export function agentEnvironment(
  config: AppConfig,
  apis: readonly NativeApi[] = nativeApis(config),
): Readonly<Record<string, string>> {
  return Object.assign(
    { WIREBOT_EVENTS: eventsDirectory(config.dataDirectory) },
    ...apis.map((api) => api.environment),
  );
}
