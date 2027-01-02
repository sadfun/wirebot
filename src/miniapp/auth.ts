/** Who opened the Mini App, by Telegram's word, which the bot's token signs. */
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { BridgeError } from "../shared/errors.js";

const maxAgeSeconds = 60 * 60;
/** How far ahead of this clock Telegram's may be. */
const clockSkewSeconds = 30;

const userSchema = z.object({
  id: z.number().int().positive(),
  is_bot: z.literal(false).optional(),
});

/**
 * The Telegram user whom WebApp.initData names, which the page passes on as it
 * is; refused unless the bot signed it within the hour. Whether that user may
 * use the bot, the bot says.
 */
export function telegramUserOf(initData: string, botToken: string): number {
  const fields = new URLSearchParams(initData);
  const received = Buffer.from(fields.get("hash") ?? "", "hex");
  fields.delete("hash");
  const signed = [...fields].map(([key, value]) => `${key}=${value}`).sort();
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secret).update(signed.join("\n")).digest();
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    throw refused("Invalid Telegram initialization signature");
  }

  const age = Date.now() / 1_000 - Number(fields.get("auth_date"));
  // Said this way round, a date that is no number is refused too.
  if (!(age >= -clockSkewSeconds && age <= maxAgeSeconds)) {
    throw refused("Expired Telegram initialization data");
  }

  const user = userSchema.safeParse(JSON.parse(fields.get("user") ?? "null"));
  if (!user.success) throw refused("Invalid Telegram user");
  return user.data.id;
}

function refused(message: string): BridgeError {
  return new BridgeError(message, "MINIAPP_UNAUTHORIZED");
}
