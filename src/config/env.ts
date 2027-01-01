import { resolve } from "node:path";
import { z } from "zod";
import { type ConfiguredAccess, wholeWorkspace } from "../core/access.js";
import type { LogLevel } from "../shared/logger.js";

const telegramUser = z
  .string()
  .trim()
  .regex(/^0*[1-9]\d*$/u, "Telegram user IDs are numbers, such as 123456789")
  .transform((id) => id.replace(/^0+/u, ""));
const slackUser = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[UW][A-Z0-9]{2,}$/u, "Slack user IDs look like U0123ABCDEF");
const discordUser = z
  .string()
  .trim()
  .regex(/^\d{15,20}$/u, "Discord user IDs are numbers, such as 123456789012345678");

/** `*_OWNER_ID` names a messenger's owner. The lists are of before it: see `accessOf`. */
const envSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(20).optional(),
  TELEGRAM_OWNER_ID: telegramUser.optional(),
  TELEGRAM_ALLOWED_USER_IDS: z.string().min(1).optional(),
  TELEGRAM_API_BASE: z.url().default("https://api.telegram.org"),
  TELEGRAM_POLL_TIMEOUT: z.coerce.number().int().min(1).max(50).default(30),
  SLACK_BOT_TOKEN: z.string().startsWith("xoxb-").optional(),
  SLACK_APP_TOKEN: z.string().startsWith("xapp-").optional(),
  SLACK_OWNER_ID: slackUser.optional(),
  SLACK_ALLOWED_USER_IDS: z.string().min(1).optional(),
  SLACK_ADMIN_USER_IDS: z.string().min(1).optional(),
  DISCORD_BOT_TOKEN: z
    .string()
    .min(20)
    // As some copy it from an Authorization header.
    .transform((token) => token.replace(/^(?:Bot|Bearer)\s+/iu, ""))
    .optional(),
  DISCORD_OWNER_ID: discordUser.optional(),
  DISCORD_ALLOWED_USER_IDS: z.string().min(1).optional(),
  DISCORD_ADMIN_USER_IDS: z.string().min(1).optional(),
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
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65_535).default(8787),
  /** Telegram's API for agents listens here, Slack's on the next port and Discord's on the one after. */
  WIREBOT_API_PORT: z.coerce.number().int().min(1).max(65_533).default(8788),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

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
  // No longer read, but an older installation's .env may still hold it.
  "CODEX_CHATGPT_ACCOUNT_ID",
  "DISCORD_ADMIN_USER_IDS",
  "DISCORD_ALLOWED_USER_IDS",
  "DISCORD_OWNER_ID",
  "PUBLIC_URL",
  "SLACK_ADMIN_USER_IDS",
  "SLACK_ALLOWED_USER_IDS",
  "SLACK_OWNER_ID",
  "TELEGRAM_ALLOWED_USER_IDS",
  "TELEGRAM_API_BASE",
  "TELEGRAM_OWNER_ID",
  "TELEGRAM_POLL_TIMEOUT",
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
  readonly access: ConfiguredAccess;
}

export interface TelegramConfig {
  readonly botToken: string;
  readonly access: ConfiguredAccess;
}

export interface DiscordConfig {
  readonly botToken: string;
  readonly access: ConfiguredAccess;
}

export interface AppConfig {
  readonly telegram: TelegramConfig | undefined;
  readonly telegramApiBase: string;
  readonly telegramPollTimeout: number;
  readonly slack: SlackConfig | undefined;
  readonly discord: DiscordConfig | undefined;
  readonly publicUrl: string | undefined;
  readonly tunnelMode: "auto" | "off";
  readonly container: boolean;
  readonly dataDirectory: string;
  readonly assetsDirectory: string | undefined;
  readonly skillsDirectory: string | undefined;
  readonly agents: readonly string[] | undefined;
  readonly workspace: string;
  readonly host: string;
  readonly port: number;
  /** The first port of the messengers' APIs for agents (see `src/native`). */
  readonly apiPort: number;
  readonly logLevel: LogLevel;
}

export function loadAppConfig(environment: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.parse(environment);
  const telegram = telegramConfigFromParsed(parsed);
  const slack = slackConfigFromParsed(parsed);
  const discord = discordConfigFromParsed(parsed);

  return {
    telegram,
    telegramApiBase: parsed.TELEGRAM_API_BASE.replace(/\/$/, ""),
    telegramPollTimeout: parsed.TELEGRAM_POLL_TIMEOUT,
    slack,
    discord,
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
    host: parsed.HOST,
    port: parsed.PORT,
    apiPort: parsed.WIREBOT_API_PORT,
    logLevel: parsed.LOG_LEVEL,
  };
}

function optionalPath(path: string | undefined): string | undefined {
  return path === undefined ? undefined : resolve(path);
}

function telegramConfigFromParsed(parsed: z.infer<typeof envSchema>): TelegramConfig | undefined {
  const { TELEGRAM_BOT_TOKEN: botToken, TELEGRAM_OWNER_ID: owner } = parsed;
  const allowed = parsed.TELEGRAM_ALLOWED_USER_IDS;
  if ([botToken, owner, allowed].every((field) => field === undefined)) return undefined;
  if (botToken === undefined || (owner ?? allowed) === undefined) {
    throw new Error("Telegram needs TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_ID set together");
  }
  return { botToken, access: accessOf(telegramUser, owner, allowed) };
}

function slackConfigFromParsed(parsed: z.infer<typeof envSchema>): SlackConfig | undefined {
  const { SLACK_BOT_TOKEN: botToken, SLACK_APP_TOKEN: appToken, SLACK_OWNER_ID: owner } = parsed;
  const { SLACK_ALLOWED_USER_IDS: allowed, SLACK_ADMIN_USER_IDS: admins } = parsed;
  if ([botToken, appToken, owner, allowed].every((field) => field === undefined)) return undefined;
  if (botToken === undefined || appToken === undefined || (owner ?? allowed) === undefined) {
    throw new Error("Slack needs SLACK_BOT_TOKEN, SLACK_APP_TOKEN and SLACK_OWNER_ID set together");
  }
  return { botToken, appToken, access: accessOf(slackUser, owner, allowed, admins) };
}

function discordConfigFromParsed(parsed: z.infer<typeof envSchema>): DiscordConfig | undefined {
  const { DISCORD_BOT_TOKEN: botToken, DISCORD_OWNER_ID: owner } = parsed;
  const { DISCORD_ALLOWED_USER_IDS: allowed, DISCORD_ADMIN_USER_IDS: admins } = parsed;
  if ([botToken, owner, allowed].every((field) => field === undefined)) return undefined;
  if (botToken === undefined || (owner ?? allowed) === undefined) {
    throw new Error("Discord needs DISCORD_BOT_TOKEN and DISCORD_OWNER_ID set together");
  }
  return { botToken, access: accessOf(discordUser, owner, allowed, admins) };
}

/**
 * Before 0.7 a configuration named no owner: everyone it let in reached the
 * settings, or the admins among them alone. The first of these is taken for the
 * owner, and the others stay let in; `*` is Slack's whole workspace.
 */
function accessOf(
  user: z.ZodType<string>,
  owner: string | undefined,
  allowed: string | undefined,
  admins?: string,
): ConfiguredAccess {
  const everyone = user === slackUser && allowed?.trim() === "*";
  const ids = (list: string | undefined): readonly string[] =>
    list === undefined ? [] : z.array(user).parse(list.split(","));
  const people = everyone ? [] : ids(allowed);
  const mayBeOwner =
    admins === undefined ? people : ids(admins).filter((id) => everyone || people.includes(id));
  const named = owner ?? mayBeOwner[0];
  return {
    owner: named,
    letIn: [
      ...(everyone ? [{ kind: "workspace", id: wholeWorkspace } as const] : []),
      ...people.filter((id) => id !== named).map((id) => ({ kind: "person", id }) as const),
    ],
  };
}
