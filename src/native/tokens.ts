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

const label = "wirebot local API token";

/** `<bot id>:<43 characters>`: libraries read the bot's id from the token. */
export function localTelegramToken(real: string): string {
  const botId = /^\d+(?=:)/u.exec(real)?.[0] ?? "";
  return `${botId}:${derived(real).toString("base64url")}`;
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
  const botId = /^[^.]+(?=\.)/u.exec(real)?.[0] ?? "";
  const rest = derived(real).toString("base64url");
  return `${botId}.${rest.slice(0, 6)}.${rest.slice(6)}`;
}

/** Whether a client sent the local token, compared in constant time. */
export function isLocalToken(supplied: string, local: string): boolean {
  const given = Buffer.from(supplied);
  const expected = Buffer.from(local);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function derived(real: string): Buffer {
  return createHmac("sha256", real).update(label).digest();
}
