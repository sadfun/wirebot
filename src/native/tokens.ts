/**
 * The tokens agents use in place of the bots' own. Each is derived from the
 * real token rather than stored, so it stays the same across restarts, and a
 * script that keeps it goes on working, until the real token changes. Each
 * is shaped like the messenger's own, since bot libraries check a token's
 * form before they send it. Each keeps of the real token only the bot's id,
 * which is no secret, and nothing of a value without one, such as another
 * messenger's token put in the wrong variable.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Messengers } from "../config/env.js";

const label = "wirebot local API token";

/** `<bot id>:<43 characters>`: libraries read the bot's id from the token. */
export function localTelegramToken(real: string): string {
  return `${telegramBotId(real) ?? ""}:${derived(real).toString("base64url")}`;
}

export function localSlackToken(real: string): string {
  return `xoxb-wirebot-${derived(real).toString("hex")}`;
}

/**
 * Three parts, as Discord's own: the first is the bot's id, which libraries
 * decode; some check that there are three, and that the second has six
 * characters or more.
 */
export function localDiscordToken(real: string): string {
  const rest = derived(real).toString("base64url");
  return `${discordBotId(real) ?? ""}.${rest.slice(0, 6)}.${rest.slice(6)}`;
}

/** Whether a client sent the local token, compared in constant time. */
export function isLocalToken(supplied: string, local: string): boolean {
  const given = Buffer.from(supplied);
  const expected = Buffer.from(local);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function telegramBotId(token: string): string | undefined {
  return /^\d+(?=:)/u.exec(token)?.[0];
}

function discordBotId(token: string): string | undefined {
  return /^[^.]+(?=\.)/u.exec(token)?.[0];
}

/**
 * What stays the same of each bot when its token is made anew; a token of
 * another form is itself. Of Slack also the app, which may have a bot in
 * several places: Slack gives each event to one of those that listen to it.
 */
export function botIds({ telegram, slack, discord }: Partial<Messengers>): readonly string[] {
  const ids = {
    telegram: telegram && (telegramBotId(telegram.botToken) ?? telegram.botToken),
    // xoxb-<workspace>-<bot>-<secret>
    slack: slack?.botToken.split("-").slice(0, 3).join("-"),
    // xapp-1-<app>-<number>-<secret>
    slackApp: slack?.appToken.split("-").slice(0, 3).join("-"),
    discord: discord && (discordBotId(discord.botToken) ?? discord.botToken),
  };
  return Object.entries(ids).flatMap(([messenger, id]) =>
    id === undefined ? [] : [`${messenger}:${id}`],
  );
}

function derived(real: string): Buffer {
  return createHmac("sha256", real).update(label).digest();
}
