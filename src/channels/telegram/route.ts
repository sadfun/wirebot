import type { Message } from "grammy/types";
import type { InboundCommand } from "../../core/channel.js";
import { commandName } from "../../core/commands.js";

export type TelegramDestination =
  | { readonly kind: "chat" }
  | { readonly kind: "topic"; readonly messageThreadId: number }
  | { readonly kind: "directMessagesTopic"; readonly directMessagesTopicId: number }
  | { readonly kind: "genericThread"; readonly replyToMessageId: number };

export interface TelegramReplyRoute {
  readonly destination: TelegramDestination;
}

export interface TelegramIncomingRoute {
  readonly reply: TelegramReplyRoute;
  readonly conversationSuffix: string;
}

export type TelegramCommandMatch =
  | { readonly kind: "command"; readonly command: InboundCommand }
  | { readonly kind: "otherBot" }
  | { readonly kind: "none" };

export function routeTelegramMessage(message: Message): TelegramIncomingRoute | undefined {
  const directMessagesTopicId = message.direct_messages_topic?.topic_id;
  if (directMessagesTopicId !== undefined) {
    return {
      conversationSuffix: `direct:${directMessagesTopicId}`,
      reply: { destination: { kind: "directMessagesTopic", directMessagesTopicId } },
    };
  }
  if (message.chat.is_direct_messages === true) return undefined;

  const messageThreadId = message.message_thread_id;
  if (message.is_topic_message === true && messageThreadId !== undefined) {
    return {
      // Preserve the existing durable key for ordinary forum and private-chat topics.
      conversationSuffix: String(messageThreadId),
      reply: { destination: { kind: "topic", messageThreadId } },
    };
  }
  if (messageThreadId !== undefined) {
    return {
      // A generic thread ID identifies its root message. It is not a forum topic parameter.
      conversationSuffix: String(messageThreadId),
      reply: { destination: { kind: "genericThread", replyToMessageId: messageThreadId } },
    };
  }
  return {
    conversationSuffix: "0",
    reply: { destination: { kind: "chat" } },
  };
}

/** `/name` or `/name@bot` at the start of a message, each read as far as it goes. */
const commandToken = new RegExp(`^/(${commandName})(?:@([a-z0-9_]+))?`, "i");

export function matchTelegramCommand(
  message: Message,
  botUsername: string | undefined,
): TelegramCommandMatch {
  const text = message.text;
  if (text === undefined) return { kind: "none" };

  // Telegram marks a command with an entity. Without one (synthetic updates, compatible Bot
  // API implementations) only a one-line message is read as a command, so a caption never is.
  const marked = message.entities?.some(
    (entity) => entity.type === "bot_command" && entity.offset === 0,
  );
  if (!marked && (message.entities !== undefined || /[\r\n]/u.test(text))) return { kind: "none" };

  const match = commandToken.exec(text);
  if (match === null) return { kind: "none" };
  const [token, name = "", target] = match;
  if (target !== undefined && target.toLowerCase() !== botUsername?.toLowerCase()) {
    return { kind: "otherBot" };
  }
  // Telegram marks only letters, digits and `_`, so its mark may end inside an agent's
  // command (`/review-branch`); a name that runs on into a path (`/Users/me`) is no command.
  const rest = text.slice(token.length);
  const fits = marked ? !/^[/@]/u.test(rest) : /^(?:[ \t]|$)/u.test(rest);
  if (!fits) return { kind: "none" };
  return { kind: "command", command: { name: name.toLowerCase(), args: rest.trimStart() } };
}
