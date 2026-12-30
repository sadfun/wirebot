import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { TelegramConfig } from "../config/env.js";
import { BridgeError } from "../shared/errors.js";

const telegramUserSchema = z
  .object({
    id: z.number().int().positive().safe(),
    is_bot: z.boolean().optional(),
  })
  .strip();

/** A bot whose button opens the Mini App. */
export interface MiniAppBot extends TelegramConfig {
  readonly workspace: string;
}

export interface TelegramInitDataOptions {
  readonly bots: readonly MiniAppBot[];
  readonly maxAgeSeconds: number;
  readonly now?: Date;
}

export interface TelegramInitDataUser {
  readonly id: number;
  /** The workspace of the bot that signed the data. */
  readonly workspace: string;
}

const MAX_CLOCK_SKEW_SECONDS = 30;

/**
 * Verifies Telegram's raw WebApp.initData and throws unless it is freshly
 * signed by one of the bots, for a human user on its allowlist. The raw string must be passed as-is
 * by the Mini App, not reconstructed client-side.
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
  const receivedHashBytes = Buffer.from(receivedHash, "hex");
  const bot = options.bots.find(({ botToken }) => {
    const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
    const expected = createHmac("sha256", secret).update(signedFields).digest();
    return timingSafeEqual(expected, receivedHashBytes);
  });
  if (bot === undefined) {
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
    throw new BridgeError("Expired Telegram initialization data", "MINIAPP_UNAUTHORIZED");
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
  if (user.is_bot === true || !bot.allowedUserIds.has(user.id)) {
    throw new BridgeError("This Telegram user is not allowed", "MINIAPP_FORBIDDEN");
  }
  return { id: user.id, workspace: bot.workspace };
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
