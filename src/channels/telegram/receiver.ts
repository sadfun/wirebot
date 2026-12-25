/**
 * What Telegram brings, sorted: what a person the bot obeys says goes to the
 * core as a message or a command, what others say in a group is overheard, and
 * presses go to the question or the command their button is of.
 */
import type { CallbackQuery, Message, MessageGenerationStopped, User } from "grammy/types";
import type {
  ConversationAddress,
  InboundCommand,
  InboundMessage,
  Inbox,
} from "../../core/channel.js";
import { type CommandReading, readCommand } from "../../core/commands.js";
import { KeyedSerialQueue, withTimeout } from "../../shared/async.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { readArriving } from "../arrivals.js";
import { decodeCommandAction } from "../command-actions.js";
import { reactToTelegramMessage } from "../reactions.js";
import { AlbumCollector } from "./albums.js";
import { ArrivingMessage } from "./arriving.js";
import { matchTelegramCommand } from "./command.js";
import { TelegramGuestResponder } from "./guest.js";
import { type FileSource, InboundFiles } from "./inbound-files.js";
import { isTelegramTopicLifecycleMessage, overheardText } from "./message.js";
import { chatName, personName, speakerName, telegramChatTitle } from "./names.js";
import { isPersonalChat, type TelegramPlace, telegramPlace } from "./place.js";
import { telegramConversationKey, telegramDeliveryTarget } from "./references.js";
import { type TelegramAnswering, TelegramResponder } from "./responder.js";

/** As the bot stops, the albums sent just before get this long to reach the core. */
const handoverTimeoutMs = 5_000;

interface TelegramReception {
  readonly inbox: Inbox;
  readonly botUsername: string;
  readonly allowedUserIds: ReadonlySet<number>;
  readonly files: FileSource;
  readonly answering: TelegramAnswering;
  readonly logger: Logger;
}

type Said = Pick<
  InboundMessage,
  "id" | "text" | "syntheticText" | "context" | "command" | "attachments" | "react"
>;

export class TelegramReceiver {
  readonly #reception: TelegramReception;
  readonly #logger: Logger;
  readonly #albums = new AlbumCollector((sender, album) => this.albumArrived(sender, album));
  /** A person's messages in a chat, in order: what follows an album waits for its files. */
  readonly #handover = new KeyedSerialQueue();

  public constructor(reception: TelegramReception) {
    this.#reception = reception;
    this.#logger = reception.logger;
  }

  /**
   * Take a message of a chat the bot is in. Nothing is awaited before an album's
   * item is with the others: updates are handled at once, and only begin in order.
   */
  public async receive(message: Message): Promise<void> {
    const { from } = message;
    if (from === undefined || isTelegramTopicLifecycleMessage(message)) return;
    const { questions } = this.#reception.answering;
    const place = telegramPlace(message);
    if (place === undefined) {
      this.#logger.warn("Ignored unroutable Telegram direct message", idsOf(message));
      return;
    }
    const match = matchTelegramCommand(message, this.#reception.botUsername);
    if (!this.isAllowed(from) || match.kind === "otherBot") {
      await this.overhear(message, place);
      return;
    }

    this.#logger.debug("Accepted Telegram message", idsOf(message));
    const sender = `${telegramConversationKey(place)}:${from.id}`;
    const begin = (): ArrivingMessage =>
      new ArrivingMessage(message, { place, from }, this.files());
    if (message.media_group_id !== undefined) {
      this.#albums.add(sender, message.media_group_id, message, begin);
      return;
    }
    this.#albums.flush(sender);
    const { command, whole } = this.reading(message);
    if (command !== undefined && !whole) {
      await this.deliver(this.command(message, { place, from }, command));
      return;
    }
    const arriving = begin();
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
    if (!this.isAllowed(from)) {
      this.refuse(message);
      return;
    }
    const { answering, botUsername } = this.#reception;
    if (matchTelegramCommand(message, botUsername).kind === "otherBot") return;
    const place: TelegramPlace = { chatId: message.chat.id, destination: { kind: "chat" } };
    const arriving = new ArrivingMessage(message, { place, from }, this.files(), references);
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
      id: `guest:${queryId}`,
      address: {
        channel: "telegram",
        key: `telegram:guest:${queryId}`,
        isPrivate: message.chat.type === "private",
        isGuest: true,
      },
      sender: { id: String(from.id), displayName: personName(from) },
      // Every allowlisted Telegram user is an instance admin.
      isAdmin: true,
      responder: new TelegramGuestResponder(answering.api, queryId),
    });
  }

  /** Take a press on a button of the bot's. */
  public async press(query: CallbackQuery): Promise<void> {
    const { api, questions } = this.#reception.answering;
    const command = decodeCommandAction(query.data ?? "");
    if (command === undefined) {
      await questions.press(query);
      return;
    }
    if (!this.isAllowed(query.from)) return;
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
    const said = {
      id: `callback:${query.id}`,
      text: commandLine(command),
      command,
      attachments: [],
    };
    await this.deliver(this.inbound(said, addressOf(message, place), { place, from: query.from }));
  }

  /** The person pressed Stop on a draft: the same as sending /stop where it is shown. */
  public async generationStopped(stopped: MessageGenerationStopped, id: number): Promise<void> {
    const { chat: person, message_thread_id: messageThreadId } = stopped;
    if (!this.isAllowed(person)) return;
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
    const said = { id: `stop:${id}`, text: commandLine(command), command, attachments: [] };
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

  private albumArrived(sender: string, album: ArrivingMessage): void {
    const coming = this.onItsWay(album, this.compose(album));
    this.handOver(sender, coming).catch((error: unknown) => {
      this.#logger.error("Telegram album could not be read", error, idsOf(album.first));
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
      this.#logger.error("Telegram message handler failed", error, { messageId: inbound.id });
      await inbound.responder
        .sendText(`Bridge error: ${errorMessage(error)}`)
        .catch(() => undefined);
    }
  }

  /** Pass on what was said in a group to others than the bot, or by those it does not obey. */
  private async overhear(message: Message, place: TelegramPlace): Promise<void> {
    if (isPersonalChat(place)) {
      this.refuse(message);
      return;
    }
    const text = overheardText(message);
    if (text.length === 0) return;
    await this.#reception.inbox.overheard(addressOf(message, place), {
      id: String(message.message_id),
      at: new Date(message.date * 1_000).toISOString(),
      sender: speakerName(message),
      text,
    });
  }

  private refuse(message: Message): void {
    this.#logger.debug("Ignored Telegram message from unauthorized user", idsOf(message));
  }

  /** What a message to the bot is: a caption's command is `/new`, or none. */
  private reading(message: Message): CommandReading {
    const match = matchTelegramCommand(message, this.#reception.botUsername);
    return readCommand(
      match.kind === "command" ? match.command : undefined,
      message.text === undefined,
    );
  }

  private command(
    message: Message,
    sent: { readonly place: TelegramPlace; readonly from: User },
    command: InboundCommand,
  ): InboundMessage {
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

  /** A person's message in a chat, answered and reacted to where it stands. */
  private said(
    message: Message,
    sent: { readonly place: TelegramPlace; readonly from: User },
    content: Omit<Said, "id" | "react">,
  ): InboundMessage {
    const { api } = this.#reception.answering;
    const react = async (reaction: string): Promise<void> =>
      await reactToTelegramMessage(api, message.chat.id, message.message_id, reaction);
    return this.inbound(
      { ...content, id: String(message.message_id), react },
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
      address,
      sender: { id: String(from.id), displayName: personName(from) },
      // Every allowlisted Telegram user is an instance admin.
      isAdmin: true,
      responder: new TelegramResponder(this.#reception.answering, {
        place,
        userId: from.id,
        messageId,
      }),
    };
  }

  /** Never a bot, whoever put it on the list: two that answer each other would not stop. */
  private isAllowed(person: { readonly id: number; readonly is_bot?: boolean }): boolean {
    return person.is_bot !== true && this.#reception.allowedUserIds.has(person.id);
  }

  private files(): InboundFiles {
    return new InboundFiles(this.#reception.files, this.#logger);
  }
}

type PersonNamed = Parameters<typeof personName>[0];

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
