/** The names Telegram's people, chats and forwarded messages go by. */
import type { Message, MessageOrigin, User } from "grammy/types";
import type { TelegramDestination } from "./place.js";

/** A person's name, as people see it over their messages. */
export function personName(user: Pick<User, "id" | "first_name" | "last_name">): string {
  return [user.first_name, user.last_name].filter(Boolean).join(" ") || `user #${user.id}`;
}

/** Who said a message, as people see it: Telegram names a stand-in as the sender of one said for a chat. */
export function speakerName(message: Message): string {
  const { sender_chat: chat, author_signature: signature } = message;
  if (chat === undefined) {
    return message.from === undefined ? "somebody" : personName(message.from);
  }
  // Said for the group itself, a message is an anonymous admin's.
  if (chat.id !== message.chat.id) return chat.title ?? chatName(chat);
  return signature === undefined ? "an anonymous admin" : `an anonymous admin (${signature})`;
}

/** A person with their username, which tells two of a name apart. */
export function userName(user: User): string {
  const name = personName(user);
  return user.username ? `${name} (@${user.username})` : name;
}

/** What people call the chat a message is in: the person, the group, or one of its topics. */
export function telegramChatTitle(
  message: Message,
  destination: TelegramDestination,
): string | undefined {
  const chat = chatName(message.chat);
  switch (destination.kind) {
    case "chat":
      return chat;
    case "topic": {
      // Only a message that answers none other names its topic: it answers the topic's opening.
      // Otherwise the title stays as it was.
      const topic = message.reply_to_message?.forum_topic_created?.name;
      return topic === undefined ? undefined : `${chat} › ${topic}`;
    }
    case "directMessagesTopic":
      return `${chat} › direct messages`;
  }
}

/** A chat by its title or its person, with the username, which tells two of a name apart. */
export function chatName(chat: {
  id: number;
  title?: string | undefined;
  username?: string | undefined;
  first_name?: string | undefined;
  last_name?: string | undefined;
}): string {
  const name = chat.title ?? [chat.first_name, chat.last_name].filter(Boolean).join(" ");
  const fallback = name || chat.username || `chat #${chat.id}`;
  return chat.username && fallback !== chat.username ? `${fallback} (@${chat.username})` : fallback;
}

/** Where a forwarded message came from. */
export function describeOrigin(origin: MessageOrigin): string {
  const date = new Date(origin.date * 1_000).toISOString();
  switch (origin.type) {
    case "user":
      return `${userName(origin.sender_user)} on ${date}`;
    case "hidden_user":
      return `${origin.sender_user_name} (hidden user) on ${date}`;
    case "chat":
      return `${chatName(origin.sender_chat)}${origin.author_signature ? ` (${origin.author_signature})` : ""} on ${date}`;
    case "channel":
      return `${chatName(origin.chat)} message #${origin.message_id}${origin.author_signature ? ` (${origin.author_signature})` : ""} on ${date}`;
  }
}

/** Who sent a message, for one that is quoted. */
export function messageActor(message: Message): string {
  if (message.from !== undefined) return userName(message.from);
  if (message.sender_chat !== undefined) return chatName(message.sender_chat);
  return "the earlier Telegram message";
}
