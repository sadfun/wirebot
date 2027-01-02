/**
 * What Telegram brings, sorted: what a person the bot obeys says to it goes to
 * the core as a message or a command, and presses on the bot's own buttons go to
 * the question or the command they are of. The rest, such as what people say to
 * each other in a group, is the journal's alone.
 */
import type { CallbackQuery, Message, MessageGenerationStopped, Update, User } from "grammy/types";
import type { Access } from "../../core/access.js";
import type {
  ConversationAddress,
  InboundCommand,
  InboundMessage,
  Inbox,
} from "../../core/channel.js";
import { type CommandReading, notLetInText, readCommand } from "../../core/commands.js";
import { withTimeout } from "../../shared/async.js";
import { trimOldest } from "../../shared/collections.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { ArrivalQueue } from "../arrivals.js";
import { decodeCommandAction } from "../command-actions.js";
import { AlbumCollector, type AlbumMessages } from "./albums.js";
import { matchTelegramCommand } from "./command.js";
import { knownChat } from "./directory.js";
import { TelegramGuestResponder } from "./guest.js";
import { type FileSource, InboundFiles } from "./inbound-files.js";
import { callsBot, isTelegramTopicLifecycleMessage, normalizeTelegramMessage } from "./message.js";
import { chatName, personName, telegramChatTitle } from "./names.js";
import { isPersonalChat, type TelegramPlace, telegramIds, telegramPlace } from "./place.js";
import { readPress } from "./question-text.js";
import { telegramConversationKey, telegramDeliveryTarget } from "./references.js";
import { type TelegramAnswering, TelegramResponder } from "./responder.js";

/** As the bot stops, the messages sent just before get this long to reach the core. */
const handoverTimeoutMs = 5_000;
const rememberedRefusals = 500;

interface TelegramReception {
  readonly inbox: Inbox;
  readonly botUsername: string;
  readonly access: Access;
  readonly files: FileSource;
  readonly answering: TelegramAnswering;
  readonly logger: Logger;
}

type Said = Pick<
  InboundMessage,
  "text" | "syntheticText" | "context" | "command" | "attachments" | "acknowledge"
>;

/** What came with a guest's message, which grammY does not type. */
interface WithReferences {
  readonly reference_messages?: readonly Message[];
}

/** A message of a person the bot obeys: who said it, and where it is answered. */
interface Sent {
  readonly place: TelegramPlace;
  readonly from: User;
}

export class TelegramReceiver {
  readonly #reception: TelegramReception;
  readonly #logger: Logger;
  readonly #albums = new AlbumCollector();
  /** A person's messages in a chat, in order: what follows an album or a file waits for it. */
  readonly #arrivals: ArrivalQueue;
  /** Whom it told that they are not let in, by their ids. */
  readonly #refused = new Set<string>();

  public constructor(reception: TelegramReception) {
    this.#reception = reception;
    this.#logger = reception.logger;
    this.#arrivals = new ArrivalQueue(async (message) => await reception.inbox.received(message));
  }

  /** Take an update; `taken` is called once it is known to be Wirebot's own, for the journal. */
  public async take(update: Update & WithReferences, taken: () => void): Promise<void> {
    const { message, guest_message: guest, callback_query: query } = update;
    const { stopped_message_generation: stopped } = update;
    if (message !== undefined) await this.receive(message, taken);
    else if (guest !== undefined) {
      const { reference_messages: own }: Message & WithReferences = guest;
      await this.receiveGuest(guest, update.reference_messages ?? own ?? [], taken);
    } else if (query !== undefined) await this.press(query, taken);
    else if (stopped !== undefined) await this.generationStopped(stopped, taken);
  }

  /**
   * Take a message of a chat the bot is in. It has its place among the others
   * before anything is awaited: updates are handled at once, and only begin in order.
   */
  private async receive(message: Message, taken: () => void): Promise<void> {
    const sent = this.sent(message);
    if (sent === undefined) {
      this.leave(message);
      return;
    }
    const { media_group_id: albumId } = message;
    if (albumId === undefined) {
      if (!this.isToBot([message], sent)) return;
      taken();
      await this.arrive(message, sent, this.read([message], sent));
      return;
    }
    const { isFirst, whole } = this.#albums.join(albumId, message);
    // Of a group's album, only the item with the caption tells whom it is to.
    const read = async (): Promise<InboundMessage | undefined> => {
      const messages = await whole;
      if (!this.isToBot(messages, sent)) return undefined;
      taken();
      return isFirst ? await this.read(messages, sent) : undefined;
    };
    if (isFirst) await this.arrive(message, sent, read());
    else await read();
  }

  /** Bring a message to the core in its sender's order; it is read meanwhile, beside the others. */
  private async arrive(
    message: Message,
    { place, from }: Sent,
    coming: Promise<InboundMessage | undefined>,
  ): Promise<void> {
    this.#logger.debug("Accepted Telegram message", idsOf(message));
    // Its turn hears of a failure; until then it is nobody's.
    coming.catch(() => undefined);
    const chat = telegramConversationKey(place);
    const sender = `${chat}:${from.id}`;
    const arrival = this.#reception.inbox.arriving(chat);
    // A stop or a new session does not wait for the messages it takes back, nor an answer for what is no answer.
    const isUrgent =
      message.media_group_id === undefined &&
      (this.reading(message).urgent || this.#reception.answering.questions.expects(from.id, place));
    if (isUrgent) await this.#arrivals.takeNow(sender, arrival, async () => await coming);
    else await this.#arrivals.take(sender, arrival, async () => await coming);
  }

  /** Take a message of a chat the bot is not in, from a person who called it there. */
  private async receiveGuest(
    message: Message,
    references: readonly Message[],
    taken: () => void,
  ): Promise<void> {
    const { from, guest_query_id: queryId } = message;
    const { answering, botUsername, inbox } = this.#reception;
    if (from === undefined || queryId === undefined || !this.letsIn(from, undefined)) return;
    if (matchTelegramCommand(message, botUsername).kind === "otherBot") return;
    taken();
    const place: TelegramPlace = { chatId: message.chat.id, destination: { kind: "chat" } };
    const content = await this.contentOf([message], references);
    // A bare mention calls the bot to what it replies to or comes with, and is kept for it.
    // Telegram usernames are [A-Za-z0-9_], so no regex escaping is needed.
    const text = content.text.replaceAll(new RegExp(`@${botUsername}\\b`, "giu"), "").trim();
    const isEmpty = text.length === 0 && content.context === undefined;
    if (isEmpty && content.attachments.length === 0) return;
    await inbox.received({
      ...content,
      // A guest's message goes to the agent as written: Wirebot's commands act on a chat, and a guest has none.
      text: text.length > 0 ? text : content.text,
      // Not the guest query's id: Wirebot answers the call, and it takes one answer.
      context: {
        ...content.context,
        ...telegramIds(place, from.id, message.message_id),
      },
      address: {
        channel: "telegram",
        key: `telegram:guest:${queryId}`,
        isPrivate: message.chat.type === "private",
        isGuest: true,
      },
      sender: { id: String(from.id), displayName: personName(from) },
      isOwner: this.isOwner(from),
      responder: new TelegramGuestResponder(answering.api, queryId, this.#logger),
    });
  }

  /**
   * Take a press on a button of the bot's. Another's, such as one an agent's
   * script sent, is that script's to answer: it keeps its buttons.
   */
  private async press(query: CallbackQuery, taken: () => void): Promise<void> {
    const { api, questions } = this.#reception.answering;
    const data = query.data ?? "";
    const command = decodeCommandAction(data);
    if (command === undefined && readPress(data) === undefined) return;
    taken();
    if (!this.letsIn(query.from, query.message?.chat.id)) return;
    if (command === undefined) {
      await questions.press(query);
      return;
    }
    const message = query.message as Message | undefined;
    const place = message === undefined ? undefined : telegramPlace(message);
    if (message === undefined || place === undefined) {
      await api.answerCallbackQuery(query.id, { text: "This action is unavailable." });
      return;
    }
    // Telegram takes no answer to an old press, whose command counts all the same.
    void api
      .answerCallbackQuery(query.id, { text: "Opening scheduled run…" })
      .catch(() => undefined);
    await this.run(command, addressOf(message, place), { place, from: query.from });
  }

  /** The person pressed Stop on a draft: the same as sending /stop where it is shown. */
  private async generationStopped(
    stopped: MessageGenerationStopped,
    taken: () => void,
  ): Promise<void> {
    const { chat: person, message_thread_id: messageThreadId } = stopped;
    if (!this.letsIn(person, person.id)) return;
    taken();
    const place: TelegramPlace = {
      chatId: person.id,
      destination:
        messageThreadId === undefined ? { kind: "chat" } : { kind: "topic", messageThreadId },
    };
    const address: ConversationAddress = {
      ...placeAddress(place),
      isPrivate: true,
      title: messageThreadId === undefined ? chatName(person) : undefined,
    };
    await this.run({ name: "stop", args: "" }, address, { place, from: person });
  }

  /** Run a command a button stands for. */
  private async run(
    command: InboundCommand,
    address: ConversationAddress,
    sent: { readonly place: TelegramPlace; readonly from: PersonNamed },
  ): Promise<void> {
    const text = `/${command.name} ${command.args}`.trim();
    const said: Said = { text, command, attachments: [] };
    await this.#reception.inbox.received(this.inbound(said, address, sent));
  }

  /** Wait for what is still on its way to the core, as the connector stops. */
  public async finish(): Promise<void> {
    await withTimeout(
      this.#arrivals.settled(),
      handoverTimeoutMs,
      "The last messages did not come in time",
    ).catch((error: unknown) => {
      this.#logger.warn("Telegram messages were left behind", { error: errorMessage(error) });
    });
  }

  /**
   * Whether a message, or an album, is to the bot. In a person's own chat with
   * it every one is. In a group it takes a command, a tag or a reply to the bot,
   * also in a topic it opened, so that people can talk there. The one exception
   * answers a question the bot has asked its sender.
   */
  private isToBot(messages: AlbumMessages, { place, from }: Sent): boolean {
    const { botUsername, answering } = this.#reception;
    if (isPersonalChat(place) || answering.questions.expects(from.id, place)) return true;
    return messages.some(
      (message) =>
        matchTelegramCommand(message, botUsername).kind === "command" ||
        callsBot(message, botUsername),
    );
  }

  /**
   * Who said a message, and where: a person the bot obeys, in a chat it can
   * answer in, and not as a command to another bot.
   */
  private sent(message: Message): Sent | undefined {
    const { from } = message;
    if (from === undefined || isTelegramTopicLifecycleMessage(message)) return undefined;
    const place = telegramPlace(message);
    if (place === undefined || !this.letsIn(from, place.chatId)) return undefined;
    const match = matchTelegramCommand(message, this.#reception.botUsername);
    return match.kind === "otherBot" ? undefined : { place, from };
  }

  /** Say why a message the bot does not take is left, where it is worth saying. */
  private leave(message: Message): void {
    if (message.from === undefined || isTelegramTopicLifecycleMessage(message)) return;
    const place = telegramPlace(message);
    if (place === undefined) {
      this.#logger.warn("Ignored unroutable Telegram direct message", idsOf(message));
    } else if (isPersonalChat(place) && !this.letsIn(message.from, place.chatId)) {
      this.refuse(message);
    }
  }

  /** Tell a stranger, once, how to be let in, and let the owner find them among those to let in. */
  private refuse({ chat }: Message): void {
    const person = knownChat(chat);
    if (person === undefined || this.#refused.has(person.id)) return;
    this.#refused.add(person.id);
    trimOldest(this.#refused, rememberedRefusals);
    this.#reception.access.note(person);
    this.#logger.debug("Refused someone who is not let in to Telegram", { userId: chat.id });
    this.#reception.answering.api.sendMessage(chat.id, notLetInText).catch((error: unknown) => {
      this.#logger.debug("Could not tell them so", { error: errorMessage(error) });
    });
  }

  /** What a message to the bot is: a caption's command is `/new`, or none. */
  private reading(message: Message): CommandReading {
    const match = matchTelegramCommand(message, this.#reception.botUsername);
    return readCommand(
      match.kind === "command" ? match.command : undefined,
      message.text === undefined,
    );
  }

  /** Read a message, or an album: answers go to its first, and its words are the one with the caption. */
  private async read(messages: AlbumMessages, sent: Sent): Promise<InboundMessage> {
    const [first] = messages;
    const { command, whole } = this.reading(
      messages.find((message) => message.caption !== undefined) ?? first,
    );
    // As typed: an agent reads a command only from a message that is the command alone.
    const content =
      command !== undefined && !whole
        ? { text: first.text?.trim() ?? "", attachments: [] }
        : await this.contentOf(messages);
    return this.said(first, sent, { ...content, ...(command === undefined ? {} : { command }) });
  }

  /** What the agent gets of it, once every file has come; one that failed is a note in its place. */
  private async contentOf(
    messages: AlbumMessages,
    references: readonly Message[] = [],
  ): Promise<Pick<Said, "text" | "syntheticText" | "context" | "attachments">> {
    const said = normalizeTelegramMessage(messages, references);
    const files = new InboundFiles(this.#reception.files, this.#logger);
    files.add(said.files);
    const { attachments, failures } = await files.settled();
    return {
      text: [said.text, ...failures].join("\n\n"),
      syntheticText: said.syntheticText && failures.length === 0,
      ...(said.context.length === 0 ? {} : { context: { "telegram.reply": said.context } }),
      attachments,
    };
  }

  /** A person's message in a chat, answered and marked where it stands. */
  private said(message: Message, sent: Sent, content: Omit<Said, "acknowledge">): InboundMessage {
    const { api } = this.#reception.answering;
    const acknowledge = async (): Promise<void> => {
      await api.setMessageReaction(message.chat.id, message.message_id, [
        { type: "emoji", emoji: "👀" },
      ]);
    };
    return this.inbound(
      { ...content, acknowledge },
      addressOf(message, sent.place),
      sent,
      message.message_id,
    );
  }

  private inbound(
    said: Said,
    address: ConversationAddress,
    { place, from }: { readonly place: TelegramPlace; readonly from: PersonNamed },
    messageId?: number,
  ): InboundMessage {
    return {
      ...said,
      context: { ...said.context, ...telegramIds(place, from.id, messageId) },
      address,
      sender: { id: String(from.id), displayName: personName(from) },
      isOwner: this.isOwner(from),
      responder: new TelegramResponder(this.#reception.answering, {
        place,
        userId: from.id,
        messageId,
      }),
    };
  }

  /** Never a bot, whatever the rules are: two that answer each other would not stop. */
  private letsIn(
    person: { readonly id: number; readonly is_bot?: boolean },
    chatId: number | undefined,
  ): boolean {
    return person.is_bot !== true && isLetIn(this.#reception.access, person.id, chatId);
  }

  private isOwner({ id }: PersonNamed): boolean {
    return this.#reception.access.owner === String(id);
  }
}

type PersonNamed = Parameters<typeof personName>[0];

/** Whether someone may use the bot in a chat: a person by themselves anywhere, or all in a group. */
export function isLetIn(access: Access, userId: number, chatId: number | undefined): boolean {
  const person = String(userId);
  return (
    access.owner === person ||
    access.has("person", person) ||
    (chatId !== undefined && chatId < 0 && access.has("chat", String(chatId)))
  );
}

function placeAddress(
  place: TelegramPlace,
): Pick<ConversationAddress, "channel" | "key" | "isGuest" | "deliveryTarget"> {
  return {
    channel: "telegram",
    key: telegramConversationKey(place),
    isGuest: false,
    deliveryTarget: telegramDeliveryTarget(place),
  };
}

function addressOf(message: Message, place: TelegramPlace): ConversationAddress {
  return {
    ...placeAddress(place),
    isPrivate: message.chat.type === "private",
    title: telegramChatTitle(message, place.destination),
  };
}

function idsOf(message: Message): Readonly<Record<string, number | undefined>> {
  return {
    userId: message.from?.id,
    chatId: message.chat.id,
    messageId: message.message_id,
  };
}
