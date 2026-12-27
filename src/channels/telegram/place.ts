/** Where in Telegram something is said, and how its API is told to post there. */
import type { Message } from "grammy/types";
import type { MessageContext } from "../../core/channel.js";
import { type NamedId, nativeIds } from "../native-ids.js";

export type TelegramDestination =
  | { readonly kind: "chat" }
  | { readonly kind: "topic"; readonly messageThreadId: number }
  | { readonly kind: "directMessagesTopic"; readonly directMessagesTopicId: number };

/** A chat, or a topic of one. */
export interface TelegramPlace {
  readonly chatId: number;
  readonly destination: TelegramDestination;
}

/** Where a message was said; undefined where the bot could not answer it. */
export function telegramPlace(message: Message): TelegramPlace | undefined {
  const chatId = message.chat.id;
  const directMessagesTopicId = message.direct_messages_topic?.topic_id;
  if (directMessagesTopicId !== undefined) {
    return { chatId, destination: { kind: "directMessagesTopic", directMessagesTopicId } };
  }
  if (message.chat.is_direct_messages === true) return undefined;
  const messageThreadId = message.message_thread_id;
  // A reply in a group without topics has a thread too: people see it among everything else said there.
  if (messageThreadId === undefined || message.is_topic_message !== true) {
    return { chatId, destination: { kind: "chat" } };
  }
  return { chatId, destination: { kind: "topic", messageThreadId } };
}

/** Whether a place is a person's own chat with the bot, the only kind that shows drafts. */
export function isPersonalChat(place: TelegramPlace): boolean {
  return place.chatId > 0;
}

interface TelegramSendParameters {
  readonly message_thread_id?: number;
  readonly direct_messages_topic_id?: number;
  readonly reply_parameters?: TelegramReplyParameters;
}

interface TelegramReplyParameters {
  readonly message_id: number;
  readonly allow_sending_without_reply: true;
}

/** Answer a message, or post all the same where it is gone. */
export function replyingTo(messageId: number): {
  readonly reply_parameters: TelegramReplyParameters;
} {
  return { reply_parameters: { message_id: messageId, allow_sending_without_reply: true } };
}

export function telegramSendParameters(place: TelegramPlace): TelegramSendParameters {
  const { destination } = place;
  switch (destination.kind) {
    case "topic":
      return { message_thread_id: destination.messageThreadId };
    case "directMessagesTopic":
      return { direct_messages_topic_id: destination.directMessagesTopicId };
    case "chat":
      return {};
  }
}

/** The same for a draft or a chat action, which take a topic alone. */
export function telegramActivityParameters(
  place: TelegramPlace,
): Readonly<{ message_thread_id?: number }> {
  const { destination } = place;
  switch (destination.kind) {
    case "topic":
      return { message_thread_id: destination.messageThreadId };
    case "chat":
    case "directMessagesTopic":
      return {};
  }
}

/** Where a message is, by the parameters a send there takes, and whose it is: for an agent that calls the API itself. */
export function telegramIds(
  place: TelegramPlace,
  fromId: number,
  messageId: number | undefined,
): MessageContext {
  return nativeIds("telegram", [
    ...telegramChatIds(place),
    ["message_id", messageId],
    ["from.id", fromId],
  ]);
}

/** Where a chat or a topic is, by the parameters a send there takes. */
export function telegramChatIds(place: TelegramPlace): readonly NamedId[] {
  const { message_thread_id: thread, direct_messages_topic_id: topic } =
    telegramSendParameters(place);
  return [
    ["chat_id", place.chatId],
    ["message_thread_id", thread],
    ["direct_messages_topic_id", topic],
  ];
}
