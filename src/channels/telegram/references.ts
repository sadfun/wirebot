/** Telegram's ids for the core: a conversation's key and a delivery target, both durable. */
import { z } from "zod";
import type { ProviderReference } from "../../core/channel.js";
import { decodeBase64UrlJson, encodeBase64UrlJson } from "../../shared/text.js";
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

const destinationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("chat") }),
  z.object({ kind: z.literal("topic"), messageThreadId: z.number().int() }),
  z.object({
    kind: z.literal("directMessagesTopic"),
    directMessagesTopicId: z.number().int(),
  }),
]);

const targetSchema = z.object({
  version: z.literal(1),
  chatId: z.number().int().safe(),
  destination: destinationSchema,
});

export function telegramDeliveryTarget(place: TelegramPlace): ProviderReference {
  return {
    provider: "telegram",
    resource: "destination",
    id: encodeBase64UrlJson({
      version: 1,
      chatId: place.chatId,
      destination: place.destination,
    }),
  };
}

export function parseTelegramDeliveryTarget(reference: ProviderReference): TelegramPlace {
  if (reference.provider !== "telegram" || reference.resource !== "destination") {
    throw new Error("The delivery target does not belong to Telegram");
  }
  const { chatId, destination } = targetSchema.parse(decodeBase64UrlJson(reference.id));
  return { chatId, destination };
}
