/** Reading the command a Telegram message is. */
import type { Message } from "grammy/types";
import type { InboundCommand } from "../../core/channel.js";
import { commandName } from "../../core/commands.js";

type TelegramCommandMatch =
  | { readonly kind: "command"; readonly command: InboundCommand }
  | { readonly kind: "otherBot" }
  | { readonly kind: "none" };

/** `/name` or `/name@bot` at the start of a message, each read as far as it goes. */
const commandToken = new RegExp(`^/(${commandName})(?:@([a-z0-9_]+))?`, "i");

/** The command a message's text, or its files' caption, begins with. */
export function matchTelegramCommand(message: Message, botUsername: string): TelegramCommandMatch {
  const text = message.text ?? message.caption;
  const entities = message.text === undefined ? message.caption_entities : message.entities;
  if (text === undefined) return { kind: "none" };

  // Telegram marks a command with an entity. Without one (synthetic updates, compatible Bot
  // API implementations) only a one-line message is read as a command.
  const marked = entities?.some((entity) => entity.type === "bot_command" && entity.offset === 0);
  if (!marked && (entities !== undefined || /[\r\n]/u.test(text))) return { kind: "none" };

  const match = commandToken.exec(text);
  if (match === null) return { kind: "none" };
  const [token, name = "", target] = match;
  if (target !== undefined && target.toLowerCase() !== botUsername.toLowerCase()) {
    return { kind: "otherBot" };
  }
  // Telegram marks only letters, digits and `_`, so its mark may end inside an agent's
  // command (`/review-branch`); a name that runs on into a path (`/Users/me`) is no command.
  const rest = text.slice(token.length);
  const fits = marked ? !/^[/@]/u.test(rest) : /^(?:[ \t]|$)/u.test(rest);
  if (!fits) return { kind: "none" };
  return { kind: "command", command: { name: name.toLowerCase(), args: rest.trimStart() } };
}
