/**
 * What Telegram brings, sorted: what a person the bot obeys says to it goes to
 * the core as a message or a command, and presses on the bot's own buttons go to
 * the question or the command they are of. The rest, such as what people say to
 * each other in a group, is the journal's alone.
 */
import type { CallbackQuery, Message, MessageGenerationStopped, Update, User } from "grammy/types";
import type { Admission } from "../../core/access.js";
import type {
  ConversationAddress,
  InboundCommand,
  InboundMessage,
  Inbox,
} from "../../core/channel.js";
import { type CommandReading, notLetInText, readCommand } from "../../core/commands.js";
import { type Deferred, deferred, KeyedSerialQueue, withTimeout } from "../../shared/async.js";
import { trimInsertionOrdered } from "../../shared/collections.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { readArriving } from "../arrivals.js";
import { decodeCommandAction } from "../command-actions.js";
import { AlbumCollector, type AlbumMessages } from "./albums.js";
import { ArrivingMessage } from "./arriving.js";
import { matchTelegramCommand } from "./command.js";
import { knownChat } from "./directory.js";
import { TelegramGuestResponder } from "./guest.js";
import { type FileSource, InboundFiles } from "./inbound-files.js";
import { callsBot, isTelegramTopicLifecycleMessage } from "./message.js";
import { chatName, personName, telegramChatTitle } from "./names.js";
import { isPersonalChat, type TelegramPlace, telegramIds, telegramPlace } from "./place.js";
import { readPress } from "./question-text.js";
import { telegramConversationKey, telegramDeliveryTarget } from "./references.js";
import { type TelegramAnswering, TelegramResponder } from "./responder.js";

/** As the bot stops, the albums sent just before get this long to reach the core. */
const handoverTimeoutMs = 5_000;
const rememberedRefusals = 500;

interface TelegramReception {
  readonly inbox: Inbox;
  readonly botUsername: string;
  readonly admission: Admission;
  readonly files: FileSource;
  readonly answering: TelegramAnswering;
  readonly logger: Logger;
}

type Said = Pick<
  InboundMessage,
  "text" | "syntheticText" | "context" | "command" | "attachments" | "acknowledge"
>;

/** A message of a person the bot obeys: who said it, and where it is answered. */
interface Sent {
  readonly place: TelegramPlace;
  readonly from: User;
}

export class TelegramReceiver {
  readonly #reception: TelegramReception;
  readonly #logger: Logger;
  readonly #albums = new AlbumCollector((sender, album) => this.albumArrived(sender, album));
  /** Whether each album of a group still being joined is to the bot, by its id. */
  readonly #albumsToBot = new Map<string, Deferred<boolean>>();
  /** A person's messages in a chat, in order: what follows an album waits for its files. */
  readonly #handover = new KeyedSerialQueue();
  /** Whom it told that they are not let in, by their ids. */
  readonly #refused = new Set<string>();

  public constructor(reception: TelegramReception) {
    this.#reception = reception;
    this.#logger = reception.logger;
  }

  /**
   * Take a message of a chat the bot is in. Nothing is awaited before an album's
   * item is with the others: updates are handled at once, and only begin in order.
   */
  public async receive(message: Message): Promise<void> {
    const sent = this.sent(message);
    if (sent === undefined) {
      this.leave(message);
      return;
    }
    const { place, from } = sent;
    const { questions } = this.#reception.answering;
    const sender = `${telegramConversationKey(place)}:${from.id}`;
    if (message.media_group_id !== undefined) {
      this.#albums.add(sender, message.media_group_id, message);
      return;
    }
    if (!this.isToBot([message], sent)) return;
    this.#logger.debug("Accepted Telegram message", idsOf(message));
    this.#albums.flush(sender);
    const { command, whole } = this.reading(message);
    if (command !== undefined && !whole) {
      await this.deliver(this.command(message, sent, command));
      return;
    }
    const arriving = new ArrivingMessage([message], sent, this.files());
    const inbound = this.compose(arriving);
    // A new session does not wait for the messages it takes back, nor an answer for what is no answer.
    const isFirst = command !== undefined || questions.expects(from.id, place);
    if (!(inbound instanceof Promise) && (isFirst || !this.#handover.isBusy(sender))) {
      await this.deliver(inbound);
      return;
    }
    const coming = this.onItsWay(arriving, inbound);
    // What follows a new session's first message is for that session. Otherwise only an album holds up
    // what comes after it: a single file's download does not.
    if (command !== undefined) await this.handOver(sender, coming);
    else if (isFirst) await this.deliver(await coming);
    else await this.handOver(sender, await coming);
  }

  /** Take a message of a chat the bot is not in, from a person who called it there. */
  public async receiveGuest(message: Message, references: readonly Message[] = []): Promise<void> {
    const { from, guest_query_id: queryId } = message;
    if (from === undefined || queryId === undefined) return;
    if (!this.takesGuest(message)) return;
    const { answering, botUsername } = this.#reception;
    const place: TelegramPlace = { chatId: message.chat.id, destination: { kind: "chat" } };
    const arriving = new ArrivingMessage([message], { place, from }, this.files(), references);
    const content = await arriving.content();
    // A bare mention calls the bot to what it replies to or comes with, and is kept for it.
    // Telegram usernames are [A-Za-z0-9_], so no regex escaping is needed.
    const text = content.text.replaceAll(new RegExp(`@${botUsername}\\b`, "giu"), "").trim();
    const isEmpty = text.length === 0 && content.context === undefined;
    if (isEmpty && content.attachments.length === 0) return;
    await this.deliver({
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
      responder: new TelegramGuestResponder(answering.api, queryId),
    });
  }

  /**
   * Take a press on a button of the bot's. Another's, such as one an agent's
   * script sent, is that script's to answer: it keeps its buttons.
   */
  public async press(query: CallbackQuery): Promise<void> {
    const { api, questions } = this.#reception.answering;
    const data = query.data ?? "";
    if (!isOwnPress(data)) return;
    const command = decodeCommandAction(data);
    if (command === undefined) {
      await questions.press(query);
      return;
    }
    const message = query.message as Message | undefined;
    if (!this.letsIn(query.from, message?.chat.id)) return;
    const place = message === undefined ? undefined : telegramPlace(message);
    if (message === undefined || place === undefined) {
      await api.answerCallbackQuery(query.id, { text: "This action is unavailable." });
      return;
    }
    // Telegram takes no answer to an old press, whose command counts all the same.
    void api
      .answerCallbackQuery(query.id, { text: "Opening scheduled run…" })
      .catch(() => undefined);
    const said: Said = { text: commandLine(command), command, attachments: [] };
    await this.deliver(this.inbound(said, addressOf(message, place), { place, from: query.from }));
  }

  /** The person pressed Stop on a draft: the same as sending /stop where it is shown. */
  public async generationStopped(stopped: MessageGenerationStopped): Promise<void> {
    const { chat: person, message_thread_id: messageThreadId } = stopped;
    if (!this.letsIn(person, person.id)) return;
    const command = { name: "stop", args: "" };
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
    const said: Said = { text: commandLine(command), command, attachments: [] };
    await this.deliver(this.inbound(said, address, { place, from: person }));
  }

  /** Hand the albums still being joined to the core, as the connector stops. */
  public async finish(): Promise<void> {
    this.#albums.flushAll();
    await withTimeout(
      this.#handover.settled(),
      handoverTimeoutMs,
      "The last albums did not come in time",
    ).catch((error: unknown) => {
      this.#logger.warn("Telegram albums were left behind", { error: errorMessage(error) });
    });
  }

  private albumArrived(sender: string, messages: AlbumMessages): void {
    const [first] = messages;
    const sent = this.sent(first);
    const isToBot = sent !== undefined && this.isToBot(messages, sent);
    const id = first.media_group_id ?? "";
    this.#albumsToBot.get(id)?.resolve(isToBot);
    this.#albumsToBot.delete(id);
    if (!isToBot) return;
    this.#logger.debug("Accepted Telegram album", idsOf(first));
    const album = new ArrivingMessage(messages, sent, this.files());
    const coming = this.onItsWay(album, this.compose(album));
    this.handOver(sender, coming).catch((error: unknown) => {
      this.#logger.error("Telegram album could not be read", error, idsOf(first));
    });
  }

  /** The message once it has been read, on its way from now; undefined when it is taken back meanwhile. */
  private async onItsWay(
    { place }: ArrivingMessage,
    inbound: InboundMessage | Promise<InboundMessage>,
  ): Promise<InboundMessage | undefined> {
    const arrival = this.#reception.inbox.arriving(telegramConversationKey(place));
    return await readArriving(arrival, async () => await inbound);
  }

  /** Give the core a message once the albums before it have been; resolves when its turn is over. */
  private async handOver(
    sender: string,
    inbound: InboundMessage | undefined | Promise<InboundMessage | undefined>,
  ): Promise<void> {
    // In an object, as the queue would wait for a promise itself.
    const { delivered } = await this.#handover.run(sender, async () => ({
      delivered: this.deliver(await inbound),
    }));
    await delivered;
  }

  private async deliver(inbound: InboundMessage | undefined): Promise<void> {
    if (inbound === undefined) return;
    try {
      await this.#reception.inbox.received(inbound);
    } catch (error) {
      this.#logger.error("Telegram message handler failed", error, {
        conversation: inbound.address.key,
      });
      await inbound.responder
        .sendText(`Bridge error: ${errorMessage(error)}`)
        .catch(() => undefined);
    }
  }

  /**
   * Whether an update is Wirebot's own: a message or a command it takes, a
   * press on one of its buttons, Stop on its draft. The journal says so of
   * each, as the handlers decide it: of a group album's item once the album is whole.
   */
  public isOwn(update: Update): boolean | Promise<boolean> {
    if (update.message !== undefined) return this.takes(update.message);
    if (update.guest_message !== undefined) return this.takesGuest(update.guest_message);
    if (update.callback_query !== undefined) return isOwnPress(update.callback_query.data ?? "");
    const stopped = update.stopped_message_generation;
    return stopped !== undefined && this.letsIn(stopped.chat, stopped.chat.id);
  }

  private takes(message: Message): boolean | Promise<boolean> {
    const sent = this.sent(message);
    if (sent === undefined) return false;
    const { media_group_id: albumId } = message;
    if (albumId === undefined || isPersonalChat(sent.place)) return this.isToBot([message], sent);
    const verdict = this.#albumsToBot.get(albumId) ?? deferred<boolean>();
    this.#albumsToBot.set(albumId, verdict);
    return verdict.promise;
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

  /** A guest's message the bot takes: a person it obeys called it, and no other bot. */
  private takesGuest(message: Message): boolean {
    const { from, guest_query_id: queryId } = message;
    if (from === undefined || queryId === undefined || !this.letsIn(from, undefined)) return false;
    return matchTelegramCommand(message, this.#reception.botUsername).kind !== "otherBot";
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
    trimInsertionOrdered(this.#refused, rememberedRefusals);
    this.#reception.admission.met(person);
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

  private command(message: Message, sent: Sent, command: InboundCommand): InboundMessage {
    // As typed: an agent reads a command only from a message that is the command alone.
    const said = { text: message.text?.trim() ?? "", command, attachments: [] };
    return this.said(message, sent, said);
  }

  private compose(arriving: ArrivingMessage): InboundMessage | Promise<InboundMessage> {
    const content = arriving.content();
    const { command } = this.reading(arriving.worded);
    const inbound = (ready: Awaited<typeof content>): InboundMessage =>
      this.said(arriving.first, arriving, {
        ...ready,
        ...(command === undefined ? {} : { command }),
      });
    return content instanceof Promise ? content.then(inbound) : inbound(content);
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
    return person.is_bot !== true && isLetIn(this.#reception.admission, person.id, chatId);
  }

  private isOwner({ id }: PersonNamed): boolean {
    return this.#reception.admission.owner === String(id);
  }

  private files(): InboundFiles {
    return new InboundFiles(this.#reception.files, this.#logger);
  }
}

type PersonNamed = Parameters<typeof personName>[0];

/** Whether someone may use the bot in a chat: a person by themselves anywhere, or all in a group. */
export function isLetIn(admission: Admission, userId: number, chatId: number | undefined): boolean {
  const person = String(userId);
  return (
    admission.owner === person ||
    admission.has("person", person) ||
    (chatId !== undefined && chatId < 0 && admission.has("chat", String(chatId)))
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

/** A press on a button Wirebot sent: one of a question's, or one that runs a command. */
function isOwnPress(data: string): boolean {
  return decodeCommandAction(data) !== undefined || readPress(data) !== undefined;
}

function commandLine({ name, args }: InboundCommand): string {
  return args.length === 0 ? `/${name}` : `/${name} ${args}`;
}

function idsOf(message: Message): Readonly<Record<string, number | undefined>> {
  return {
    userId: message.from?.id,
    chatId: message.chat.id,
    messageId: message.message_id,
  };
}
