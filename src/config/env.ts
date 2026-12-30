import { resolve } from "node:path";
import { z } from "zod";
import { BridgeError } from "../shared/errors.js";
import type { LogLevel } from "../shared/logger.js";

/** The bots: the main workspace's come from the environment, another's from the web app, by the same names. */
const messengerSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(20).optional(),
  TELEGRAM_ALLOWED_USER_IDS: z
    .string()
    .regex(/^\s*\d+\s*(?:,\s*\d+\s*)*$/u, "Give numeric user IDs, separated by commas.")
    .optional(),
  SLACK_BOT_TOKEN: z.string().startsWith("xoxb-").optional(),
  SLACK_APP_TOKEN: z.string().startsWith("xapp-").optional(),
  SLACK_ALLOWED_USER_IDS: z.string().min(1).optional(),
  SLACK_ADMIN_USER_IDS: z.string().min(1).optional(),
  DISCORD_BOT_TOKEN: z
    .string()
    .min(20)
    // As some copy it from an Authorization header.
    .transform((token) => token.replace(/^(?:Bot|Bearer)\s+/iu, ""))
    .optional(),
  DISCORD_ALLOWED_USER_IDS: z.string().min(1).optional(),
  DISCORD_ADMIN_USER_IDS: z.string().min(1).optional(),
});

const envSchema = messengerSchema.extend({
  TELEGRAM_API_BASE: z.url().default("https://api.telegram.org"),
  TELEGRAM_POLL_TIMEOUT: z.coerce.number().int().min(1).max(50).default(30),
  PUBLIC_URL: z
    .url()
    .refine((value) => new URL(value).protocol === "https:", "PUBLIC_URL must use HTTPS")
    .optional(),
  WIREBOT_TUNNEL: z.enum(["auto", "off"]).default("auto"),
  WIREBOT_CONTAINER: z.enum(["0", "1"]).default("0"),
  WIREBOT_DATA_DIR: z.string().min(1).default(".wirebot"),
  WIREBOT_ASSETS_DIR: z.string().min(1).optional(),
  /** Skills that come with Wirebot, shown to every agent. */
  WIREBOT_SKILLS_DIR: z.string().min(1).optional(),
  /** The agents to run, in order, such as `claude,codex`; all of them by default. */
  WIREBOT_AGENTS: z.string().min(1).optional(),
  WIREBOT_WORKSPACE: z.string().min(1).optional(),
  /** The workspace's name before Wirebot ran several agents. */
  CODEX_WORKSPACE: z.string().min(1).optional(),
  /** Whether the kernel keeps each workspace's agents from the others' files; the web app decides when unset. */
  WIREBOT_ISOLATION: z.enum(["on", "off"]).optional(),
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65_535).default(8787),
  /** Telegram's API for agents listens here, Slack's on the next port and Discord's on the one after. */
  WIREBOT_API_PORT: z.coerce.number().int().min(1).max(65_533).default(8788),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export type MessengerVariable = keyof z.infer<typeof messengerSchema>;

export const messengerVariables = Object.keys(messengerSchema.shape) as MessengerVariable[];

/** Secrets that nobody but Wirebot itself is given. docker/as-agent names them too. */
export const messengerTokenKeys = [
  "TELEGRAM_BOT_TOKEN",
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "DISCORD_BOT_TOKEN",
  // No longer read, but an older installation's .env may still hold it.
  "CODEX_CHATGPT_TOKEN",
] as const;

/**
 * Variables that agent, npm and cloudflared subprocesses never inherit from
 * Wirebot: its credentials and channel wiring, and what it tells agents
 * itself. Kept next to the schema so a new secret variable is scrubbed in
 * the same edit that adds it; `externalProcessEnvironment` in
 * shared/environment.ts consumes this set.
 */
export const bridgeOnlyEnvironmentKeys: ReadonlySet<string> = new Set([
  ...messengerTokenKeys,
  ...messengerVariables,
  // No longer read, but an older installation's .env may still hold it.
  "CODEX_CHATGPT_ACCOUNT_ID",
  "PUBLIC_URL",
  "TELEGRAM_API_BASE",
  "TELEGRAM_POLL_TIMEOUT",
  "WIREBOT_ISOLATION",
  // What src/native tells agents: inherited, they are those of the Wirebot that started this one.
  "SVDIR",
  "WIREBOT_DISCORD_API",
  "WIREBOT_DISCORD_TOKEN",
  "WIREBOT_EVENTS",
  "WIREBOT_SLACK_API",
  "WIREBOT_SLACK_TOKEN",
  "WIREBOT_TELEGRAM_API",
  "WIREBOT_TELEGRAM_TOKEN",
]);

export interface SlackConfig {
  readonly botToken: string;
  readonly appToken: string;
  /** Empty when {@link allowAllWorkspaceMembers} is on. */
  readonly allowedUserIds: ReadonlySet<string>;
  /** `SLACK_ALLOWED_USER_IDS=*`: every regular member of the workspace. */
  readonly allowAllWorkspaceMembers: boolean;
  /** When set, instance-wide commands (config, login, restart…) are limited to these users. */
  readonly adminUserIds: ReadonlySet<string> | undefined;
}

export interface TelegramConfig {
  readonly botToken: string;
  readonly allowedUserIds: ReadonlySet<number>;
}

export interface DiscordConfig {
  readonly botToken: string;
  readonly allowedUserIds: ReadonlySet<string>;
  /** When set, instance-wide commands (config, login, restart…) are limited to these users. */
  readonly adminUserIds: ReadonlySet<string> | undefined;
}

export interface Messengers {
  readonly telegram: TelegramConfig | undefined;
  readonly slack: SlackConfig | undefined;
  readonly discord: DiscordConfig | undefined;
}

export interface AppConfig extends Messengers {
  readonly telegramApiBase: string;
  readonly telegramPollTimeout: number;
  readonly publicUrl: string | undefined;
  readonly tunnelMode: "auto" | "off";
  readonly container: boolean;
  readonly dataDirectory: string;
  readonly assetsDirectory: string | undefined;
  readonly skillsDirectory: string | undefined;
  readonly agents: readonly string[] | undefined;
  readonly workspace: string;
  /** Undefined: as the web app has it. */
  readonly isolation: "on" | "off" | undefined;
  readonly host: string;
  readonly port: number;
  /** The first port of the messengers' APIs for agents (see `src/native`). */
  readonly apiPort: number;
  readonly logLevel: LogLevel;
}

export function loadAppConfig(environment: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.parse(environment);
  return {
    ...messengersFrom(environment),
    telegramApiBase: parsed.TELEGRAM_API_BASE.replace(/\/$/, ""),
    telegramPollTimeout: parsed.TELEGRAM_POLL_TIMEOUT,
    publicUrl: parsed.PUBLIC_URL?.replace(/\/$/, ""),
    tunnelMode: parsed.WIREBOT_TUNNEL,
    container: parsed.WIREBOT_CONTAINER === "1",
    dataDirectory: resolve(parsed.WIREBOT_DATA_DIR),
    assetsDirectory: optionalPath(parsed.WIREBOT_ASSETS_DIR),
    skillsDirectory: optionalPath(parsed.WIREBOT_SKILLS_DIR),
    agents: parsed.WIREBOT_AGENTS?.split(",")
      .map((id) => id.trim().toLowerCase())
      .filter((id) => id.length > 0),
    workspace: resolve(parsed.WIREBOT_WORKSPACE ?? parsed.CODEX_WORKSPACE ?? ".wirebot/workspace"),
    isolation: parsed.WIREBOT_ISOLATION,
    host: parsed.HOST,
    port: parsed.PORT,
    apiPort: parsed.WIREBOT_API_PORT,
    logLevel: parsed.LOG_LEVEL,
  };
}

/** The bots these variables name, each checked as at the start of Wirebot. */
export function messengersFrom(
  variables: Readonly<Record<string, string | undefined>>,
): Messengers {
  const parsed = messengerSchema.parse(variables);
  return {
    telegram: telegramConfigFromParsed(parsed),
    slack: slackConfigFromParsed(parsed),
    discord: discordConfigFromParsed(parsed),
  };
}

function optionalPath(path: string | undefined): string | undefined {
  return path === undefined ? undefined : resolve(path);
}

function telegramConfigFromParsed(
  parsed: z.infer<typeof messengerSchema>,
): TelegramConfig | undefined {
  const fields = [parsed.TELEGRAM_BOT_TOKEN, parsed.TELEGRAM_ALLOWED_USER_IDS];
  if (fields.every((field) => field === undefined)) return undefined;
  if (fields.some((field) => field === undefined)) {
    throw new BridgeError(
      "The Telegram connector needs TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_USER_IDS set together",
      "INCOMPLETE_CONNECTOR",
    );
  }
  const allowedUserIds = new Set(
    (parsed.TELEGRAM_ALLOWED_USER_IDS ?? "")
      .split(",")
      .map((part) => z.coerce.number().int().positive().safe().parse(part.trim())),
  );
  return { botToken: parsed.TELEGRAM_BOT_TOKEN ?? "", allowedUserIds };
}

function slackConfigFromParsed(parsed: z.infer<typeof messengerSchema>): SlackConfig | undefined {
  const fields = [parsed.SLACK_BOT_TOKEN, parsed.SLACK_APP_TOKEN, parsed.SLACK_ALLOWED_USER_IDS];
  if (fields.every((field) => field === undefined)) {
    if (parsed.SLACK_ADMIN_USER_IDS !== undefined) {
      throw new BridgeError(
        "SLACK_ADMIN_USER_IDS requires the Slack connector to be configured",
        "INCOMPLETE_CONNECTOR",
      );
    }
    return undefined;
  }
  if (fields.some((field) => field === undefined)) {
    throw new BridgeError(
      "The Slack connector needs SLACK_BOT_TOKEN, SLACK_APP_TOKEN, and SLACK_ALLOWED_USER_IDS set together",
      "INCOMPLETE_CONNECTOR",
    );
  }
  const adminUserIds =
    parsed.SLACK_ADMIN_USER_IDS === undefined
      ? undefined
      : parseSlackUserIds(parsed.SLACK_ADMIN_USER_IDS);
  if ((parsed.SLACK_ALLOWED_USER_IDS ?? "").trim() === "*") {
    return {
      botToken: parsed.SLACK_BOT_TOKEN ?? "",
      appToken: parsed.SLACK_APP_TOKEN ?? "",
      allowedUserIds: new Set(),
      allowAllWorkspaceMembers: true,
      adminUserIds,
    };
  }
  return {
    botToken: parsed.SLACK_BOT_TOKEN ?? "",
    appToken: parsed.SLACK_APP_TOKEN ?? "",
    allowedUserIds: parseSlackUserIds(parsed.SLACK_ALLOWED_USER_IDS ?? ""),
    allowAllWorkspaceMembers: false,
    adminUserIds,
  };
}

function parseSlackUserIds(raw: string): ReadonlySet<string> {
  return new Set(
    raw.split(",").map((part) =>
      z
        .string()
        .regex(
          /^[UW][A-Z0-9]{2,}$/u,
          "Slack user IDs look like U0123ABCDEF, or * for every workspace member",
        )
        .parse(part.trim().toUpperCase()),
    ),
  );
}

function discordConfigFromParsed(
  parsed: z.infer<typeof messengerSchema>,
): DiscordConfig | undefined {
  const fields = [parsed.DISCORD_BOT_TOKEN, parsed.DISCORD_ALLOWED_USER_IDS];
  if (fields.every((field) => field === undefined)) {
    if (parsed.DISCORD_ADMIN_USER_IDS !== undefined) {
      throw new BridgeError(
        "DISCORD_ADMIN_USER_IDS requires the Discord connector to be configured",
        "INCOMPLETE_CONNECTOR",
      );
    }
    return undefined;
  }
  if (fields.some((field) => field === undefined)) {
    throw new BridgeError(
      "The Discord connector needs DISCORD_BOT_TOKEN and DISCORD_ALLOWED_USER_IDS set together",
      "INCOMPLETE_CONNECTOR",
    );
  }
  return {
    botToken: parsed.DISCORD_BOT_TOKEN ?? "",
    allowedUserIds: parseDiscordUserIds(parsed.DISCORD_ALLOWED_USER_IDS ?? ""),
    adminUserIds:
      parsed.DISCORD_ADMIN_USER_IDS === undefined
        ? undefined
        : parseDiscordUserIds(parsed.DISCORD_ADMIN_USER_IDS),
  };
}

function parseDiscordUserIds(raw: string): ReadonlySet<string> {
  return new Set(
    raw.split(",").map((part) =>
      z
        .string()
        .regex(
          /^\d{15,20}$/u,
          "Discord user IDs are numeric snowflakes, such as 123456789012345678",
        )
        .parse(part.trim()),
    ),
  );
}
