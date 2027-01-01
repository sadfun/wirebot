/**
 * Whom the bot answers, by the owner's rules, and what it notes of the rest.
 * Telegram gives a bot no list of people or groups: the owner chooses from
 * those who called the bot and the groups it is in, as they are noted here.
 */
import type { Api } from "grammy";
import type { Chat, ChatMemberUpdated, Message, User } from "grammy/types";
import type { Admission, Known } from "../../core/access.js";
import { notLetInText } from "../../core/commands.js";
import { trimInsertionOrderedMap } from "../../shared/collections.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { handle, personName } from "./names.js";
import { isPersonalChat, type TelegramPlace, telegramSendParameters } from "./place.js";

/** Who says something, and where. */
export interface Caller {
  readonly place: TelegramPlace;
  readonly from: User;
}

/** Whoever goes on writing is told again only after this. */
const toldForMs = 60 * 60_000;
const toldLimit = 500;

export class Admittance {
  readonly #admission: Admission;
  readonly #api: Api;
  readonly #logger: Logger;
  /** When each was last told that they are not let in. */
  readonly #told = new Map<string, number>();

  public constructor(admission: Admission, api: Api, logger: Logger) {
    this.#admission = admission;
    this.#api = api;
    this.#logger = logger;
  }

  /**
   * Whether the bot answers a person there. A group's rule is for its members:
   * it opens no private chat, nor a channel's direct messages, where anyone may
   * write. Never a bot, whoever let it in: two that answer each other would not stop.
   */
  public letsIn(
    person: { readonly id: number; readonly is_bot?: boolean },
    place: TelegramPlace | undefined,
  ): boolean {
    if (person.is_bot === true) return false;
    const id = String(person.id);
    if (id === this.#admission.owner || this.#admission.has("person", id)) return true;
    if (place === undefined || isPersonalChat(place)) return false;
    if (place.destination.kind === "directMessagesTopic") return false;
    return this.#admission.has("chat", String(place.chatId));
  }

  /** Someone who is not let in called the bot: the owner finds them by this. */
  public met(person: User): void {
    const { id, username } = person;
    this.#logger.debug("Someone who is not let in called the Telegram bot", { userId: id });
    this.note({ kind: "person", id: String(id), name: personName(person), ...handle(username) });
  }

  /** Someone who is not let in wrote to the bot. In a group it says nothing of it: the others would hear it too. */
  public refuse({ place, from }: Caller): void {
    this.met(from);
    if (!isPersonalChat(place)) return;
    const id = String(from.id);
    if (Date.now() - (this.#told.get(id) ?? 0) < toldForMs) return;
    this.#told.delete(id);
    this.#told.set(id, Date.now());
    trimInsertionOrderedMap(this.#told, toldLimit);
    this.#api
      .sendMessage(place.chatId, notLetInText, telegramSendParameters(place))
      .catch((error: unknown) => {
        this.#told.delete(id);
        this.#logger.debug("Could not tell someone that they are not let in", {
          userId: from.id,
          error: errorMessage(error),
        });
      });
  }

  /** What any message says of its chat: that the bot is in the group, and by which id Telegram goes on with it. */
  public heardIn({ chat, migrate_to_chat_id: next, migrate_from_chat_id: former }: Message): void {
    if (former !== undefined) this.moved(former, chat.id);
    if (next !== undefined) this.moved(chat.id, next);
    else this.metIn(chat);
  }

  /** The bot was let in to a group, or put out of it. */
  public membership({ chat, new_chat_member: bot }: ChatMemberUpdated): void {
    const isOut =
      bot.status === "left" ||
      bot.status === "kicked" ||
      (bot.status === "restricted" && !bot.is_member);
    if (isOut) this.#admission.left({ kind: "chat", id: String(chat.id) });
    else this.metIn(chat);
  }

  private metIn(chat: Chat): void {
    if (chat.type !== "group" && chat.type !== "supergroup") return;
    // A channel's direct messages have the look of a group, and no members.
    if (chat.is_direct_messages === true) return;
    const { id, title, username } = chat;
    this.note({ kind: "chat", id: String(id), name: title, ...handle(username) });
  }

  /** It is for the owner's search alone: the message it came with is taken all the same. */
  private note(known: Known): void {
    try {
      this.#admission.met(known);
    } catch (error) {
      this.#logger.warn("Could not note whom the Telegram bot met", { error: errorMessage(error) });
    }
  }

  private moved(from: number, to: number): void {
    this.#admission.moved({ kind: "chat", id: String(from) }, String(to));
  }
}
