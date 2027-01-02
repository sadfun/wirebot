/** The keys of Telegram's conversations, which are durable, and the places they name. */
import type { TelegramDestination, TelegramPlace } from "./place.js";

/** The conversation's key: a chat's, narrowed to a topic; "0" is the plain chat. */
export function telegramConversationKey(place: TelegramPlace): string {
  return `telegram:${place.chatId}:${keySuffix(place.destination)}`;
}

function keySuffix(destination: TelegramDestination): string {
  switch (destination.kind) {
    case "chat":
      return "0";
    case "topic":
      return String(destination.messageThreadId);
    case "directMessagesTopic":
      return `direct:${destination.directMessagesTopicId}`;
  }
}

const keyPattern = /^telegram:(-?\d+):(?:(\d+)|direct:(\d+))$/u;

/** The place a conversation's key names; undefined for a key of another kind, such as a guest's. */
export function telegramPlaceOf(key: string): TelegramPlace | undefined {
  const [, chat, topic, direct] = keyPattern.exec(key) ?? [];
  const chatId = Number(chat);
  if (!Number.isSafeInteger(chatId)) return undefined;
  if (direct !== undefined) {
    return {
      chatId,
      destination: { kind: "directMessagesTopic", directMessagesTopicId: Number(direct) },
    };
  }
  if (topic === "0") return { chatId, destination: { kind: "chat" } };
  return { chatId, destination: { kind: "topic", messageThreadId: Number(topic) } };
}
