import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { BridgeError } from "../shared/errors.js";

const telegramUserSchema = z
  .object({
    id: z.number().int().positive().safe(),
    is_bot: z.boolean().optional(),
  })
  .strip();

export interface TelegramInitDataOptions {
  readonly botToken: string;
  readonly maxAgeSeconds: number;
  readonly now?: Date;
}

export interface TelegramInitDataUser {
  readonly id: number;
}

const MAX_CLOCK_SKEW_SECONDS = 30;

/**
 * What the address of the Mini App carries beside the menu button, and the
 * page gives back with Telegram's data. Telegram signs that data for any page
 * the bot opens, an agent's too, which could hand it on to Wirebot as its own.
 * This is the owner's alone to know: their button's address, which Telegram
 * shows to nobody and Wirebot keeps from the agents (src/native/telegram.ts).
 */
export function miniAppKey(botToken: string, owner: string): string {
  return createHmac("sha256", botToken).update(`wirebot mini app ${owner}`).digest("base64url");
}

/** Whether a page gave the key of the owner's button. */
export function isMiniAppKey(key: unknown, botToken: string, owner: string): boolean {
  const expected = Buffer.from(miniAppKey(botToken, owner));
  const given = Buffer.from(typeof key === "string" ? key : "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Verifies Telegram's raw WebApp.initData and throws unless it is freshly
 * signed by the bot for a human user: whether that user may use the bot, the
 * bot says. The raw string must be passed as-is by the Mini App, not
 * reconstructed client-side.
 */
export function validateTelegramInitData(
  initData: string,
  options: TelegramInitDataOptions,
): TelegramInitDataUser {
  if (initData.length === 0 || initData.length > 16_384) {
    throw new BridgeError("Invalid Telegram initialization data", "MINIAPP_UNAUTHORIZED");
  }

  const parameters = new URLSearchParams(initData);
  const seen = new Set<string>();
  for (const [key] of parameters) {
    if (seen.has(key)) {
      throw new BridgeError("Duplicate Telegram initialization field", "MINIAPP_UNAUTHORIZED");
    }
    seen.add(key);
  }

  const receivedHash = parameters.get("hash");
  if (receivedHash === null || !/^[0-9a-f]{64}$/i.test(receivedHash)) {
    throw new BridgeError("Invalid Telegram initialization signature", "MINIAPP_UNAUTHORIZED");
  }

  const signedFields = [...parameters.entries()]
    .filter(([key]) => key !== "hash")
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(options.botToken).digest();
  const expectedHash = createHmac("sha256", secret).update(signedFields).digest();
  if (!timingSafeEqual(expectedHash, Buffer.from(receivedHash, "hex"))) {
    throw new BridgeError("Invalid Telegram initialization signature", "MINIAPP_UNAUTHORIZED");
  }

  const authDate = parseUnixTimestamp(parameters.get("auth_date"));
  const nowSeconds = Math.floor((options.now ?? new Date()).getTime() / 1_000);
  const maxAgeSeconds = options.maxAgeSeconds;
  if (
    !Number.isSafeInteger(nowSeconds) ||
    !Number.isSafeInteger(maxAgeSeconds) ||
    maxAgeSeconds <= 0 ||
    authDate > nowSeconds + MAX_CLOCK_SKEW_SECONDS ||
    nowSeconds - authDate > maxAgeSeconds
  ) {
    throw new BridgeError(
      "These settings have been open for too long. Close them and open them again.",
      "MINIAPP_UNAUTHORIZED",
    );
  }

  const rawUser = parameters.get("user");
  if (rawUser === null) {
    throw new BridgeError("Telegram user is missing", "MINIAPP_UNAUTHORIZED");
  }

  let parsedUser: unknown;
  try {
    parsedUser = JSON.parse(rawUser);
  } catch {
    throw new BridgeError("Invalid Telegram user", "MINIAPP_UNAUTHORIZED");
  }
  const userResult = telegramUserSchema.safeParse(parsedUser);
  if (!userResult.success) {
    throw new BridgeError("Invalid Telegram user", "MINIAPP_UNAUTHORIZED");
  }
  const user = userResult.data;
  if (user.is_bot === true) {
    throw new BridgeError("This Telegram user is a bot", "MINIAPP_FORBIDDEN");
  }
  return { id: user.id };
}

function parseUnixTimestamp(value: string | null): number {
  if (value === null || !/^\d{1,12}$/.test(value)) {
    throw new BridgeError("Invalid Telegram authentication date", "MINIAPP_UNAUTHORIZED");
  }
  const timestamp = Number(value);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new BridgeError("Invalid Telegram authentication date", "MINIAPP_UNAUTHORIZED");
  }
  return timestamp;
}
