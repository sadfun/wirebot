/**
 * New bots that a person makes from a link of this one's, which Telegram then
 * lets it manage: it hears of each and may read its token.
 */
import type { Api } from "grammy";
import type { User } from "grammy/types";
import { BridgeError, errorMessage } from "../../shared/errors.js";
import { latinWords } from "../../shared/text.js";

/** The longest username Telegram takes, without the `_bot` it ends with. */
const longestStem = 28;

/** A link of this bot's that opens Telegram's form for a new one, filled in. */
export async function newBotLink(
  api: Api,
  { username = "" }: Pick<User, "username">,
  name: string,
): Promise<string> {
  await allowManaging(api);
  const words = latinWords(name);
  // Another bot may have the username already, and of a name in another script nothing is left.
  const own = words.length === 0 ? [String(Math.floor(Math.random() * 10_000))] : words;
  const stem = [username.replace(/_?bot$/iu, ""), ...own].join("_").slice(0, longestStem);
  const suggested = `${stem.replace(/_+$/u, "")}_bot`;
  return `https://t.me/newbot/${username}/${suggested}?name=${encodeURIComponent(name)}`;
}

async function allowManaging(api: Api): Promise<void> {
  if ((await api.getMe()).can_manage_bots) return;
  try {
    await api.setMySettings({ can_manage_bots: true });
  } catch (error) {
    throw new BridgeError(
      `This bot may not make others yet, and Telegram did not let Wirebot change that (${errorMessage(error)}). Turn on Bot Management Mode in the bot's settings in @BotFather's app, then try again.`,
      "NO_BOT_MANAGEMENT",
    );
  }
}
