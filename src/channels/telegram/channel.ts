/** The Telegram connector: the bot's connection, and what the core asks of it. */
import { Bot } from "grammy";
import type { InlineKeyboardMarkup, ManagedBotUpdated, Message, Update } from "grammy/types";
import type {
  Inbox,
  LostFile,
  MadeBot,
  MessageCommandAction,
  MessageResponder,
  MessagingChannel,
  NamedChat,
  OpenedChat,
  OutboundMessage,
  ProviderReference,
} from "../../core/channel.js";
import { trimInsertionOrdered } from "../../shared/collections.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { encodeCommandAction } from "../command-actions.js";
import type { Journal } from "../journal.js";
import { idList } from "../native-ids.js";
import { DraftTraffic } from "./draft-traffic.js";
import type { FileSource } from "./inbound-files.js";
import { uploadLimitMegabytes } from "./limits.js";
import { registerCommands, registerMenuButton } from "./menu.js";
import { newBotLink } from "./new-bot.js";
import { isPersonalChat, type TelegramPlace, telegramChatIds } from "./place.js";
import { TelegramPolling } from "./polling.js";
import { TelegramPoster } from "./poster.js";
import { TelegramQuestions } from "./questions.js";
import { waitingOutRateLimits } from "./rate-limit.js";
import { TelegramReceiver } from "./receiver.js";
import {
  parseTelegramDeliveryTarget,
  telegramConversationKey,
  telegramDeliveryTarget,
  telegramPlaceOf,
} from "./references.js";
import { type TelegramAnswering, TelegramResponder } from "./responder.js";

interface WithReferences {
  readonly reference_messages?: readonly Message[];
}

/** getUpdates' largest batch. */
const rememberedUpdates = 100;

/** How long the start of a bot waits for Telegram. */
const startWaitMs = 5 * 60_000;

export class TelegramChannel implements MessagingChannel {
  public readonly name = "telegram";
  readonly #bot: Bot;
  readonly #allowedUserIds: ReadonlySet<number>;
  readonly #pollTimeout: number;
  readonly #logger: Logger;
  readonly #files: FileSource;
  readonly #answering: TelegramAnswering;
  readonly #journal: Journal;
  readonly #seenUpdates = new Set<string>();
  #receiver: TelegramReceiver | undefined;
  #polling: TelegramPolling | undefined;
  #botMade: ((bot: MadeBot) => Promise<string | undefined>) | undefined;

  public constructor(
    token: string,
    apiRoot: string,
    allowedUserIds: ReadonlySet<number>,
    pollTimeout: number,
    attachmentDirectory: string,
    journal: Journal,
    logger: Logger,
  ) {
    this.#allowedUserIds = allowedUserIds;
    this.#pollTimeout = pollTimeout;
    this.#journal = journal;
    this.#logger = logger;
    this.#bot = new Bot(token, { client: { apiRoot } });
    const { api } = this.#bot;
    api.config.use(waitingOutRateLimits(logger));
    this.#files = { api, apiRoot, botToken: token, directory: attachmentDirectory };
    const traffic = new DraftTraffic();
    this.#answering = {
      api,
      poster: new TelegramPoster(api, uploadLimitMegabytes(apiRoot), logger),
      traffic,
      questions: new TelegramQuestions(api, traffic, logger),
      logger,
    };
  }

  public async start(inbox: Inbox): Promise<void> {
    // It asks again and again without a network.
    const patience = AbortSignal.timeout(startWaitMs);
    await this.#bot.init(patience as Parameters<Bot["init"]>[0]).catch((error: unknown) => {
      throw patience.aborted ? new Error("Telegram does not answer.", { cause: error }) : error;
    });
    const { username, supports_guest_queries: guestMode } = this.#bot.botInfo;
    if (username === undefined) throw new Error("Telegram did not say what the bot is called");
    this.#logger.info("Telegram bot connected through grammY", {
      username,
      guestMode: guestMode ?? false,
    });
    void registerCommands(this.#bot.api, this.#logger);

    this.#receiver = new TelegramReceiver({
      inbox,
      botUsername: username,
      allowedUserIds: this.#allowedUserIds,
      files: this.#files,
      answering: this.#answering,
      logger: this.#logger,
    });
    this.listen(this.#receiver);
    this.#polling = new TelegramPolling(
      this.#bot,
      {
        fetch: {
          timeout: this.#pollTimeout,
          // Edits, channel posts, reactions and the bot's own membership are for the journal alone.
          allowed_updates: [
            "message",
            "edited_message",
            "channel_post",
            "edited_channel_post",
            "guest_message",
            "callback_query",
            "message_reaction",
            "my_chat_member",
            "stopped_message_generation",
            "managed_bot",
          ],
        },
        retryInterval: "exponential",
        silent: true,
      },
      this.#logger,
    );
    this.#polling.start();
  }

  /** Point the button beside the message field at the web app, or at the commands where there is none. */
  public async webAppAt(url: string | undefined): Promise<void> {
    const miniApp = url === undefined ? undefined : `${url}/miniapp`;
    await registerMenuButton(this.#bot.api, this.#allowedUserIds, miniApp, this.#logger);
  }

  public isAuthorized(principal: ProviderReference): boolean {
    const userId = this.userId(principal);
    return userId !== undefined && this.#allowedUserIds.has(userId);
  }

  public isAuthorizedAdmin(principal: ProviderReference): boolean {
    return this.isAuthorized(principal);
  }

  public get botName(): string | undefined {
    return this.#bot.isInited() ? `@${this.#bot.botInfo.username}` : undefined;
  }

  public async newBotLink(name: string): Promise<string> {
    return await newBotLink(this.#bot.api, this.#bot.botInfo, name);
  }

  public onBotMade(listener: (bot: MadeBot) => Promise<string | undefined>): void {
    this.#botMade = listener;
  }

  public async stop(): Promise<void> {
    await this.#polling?.stop();
    await this.#receiver?.finish();
    await this.#answering.questions.closeAll();
    await this.#journal.settled();
  }

  /** A chat by its chat_id, as Telegram's API names it. */
  public named(id: string): NamedChat | undefined {
    const chatId = /^-?\d+$/u.test(id) ? Number(id) : Number.NaN;
    if (!Number.isSafeInteger(chatId)) return undefined;
    const place: TelegramPlace = { chatId, destination: { kind: "chat" } };
    return { key: telegramConversationKey(place), target: telegramDeliveryTarget(place) };
  }

  /** A chat or a topic, by the parameters a send there takes. */
  public idsOf(key: string): string | undefined {
    const place = telegramPlaceOf(key);
    return place === undefined ? undefined : idList(telegramChatIds(place));
  }

  public async publish(
    target: ProviderReference,
    message: OutboundMessage,
  ): Promise<readonly LostFile[]> {
    return await this.#answering.poster.post(parseTelegramDeliveryTarget(target), {
      text: message.text,
      attachments: message.attachments ?? [],
      markup: this.commandKeyboard(message.actions ?? []),
    });
  }

  public responder(target: ProviderReference, person: ProviderReference): MessageResponder {
    const userId = this.userId(person);
    if (userId === undefined) throw new Error("The person to answer is not one of Telegram's");
    return new TelegramResponder(this.#answering, {
      place: parseTelegramDeliveryTarget(target),
      userId,
    });
  }

  /**
   * A new topic in the chat: in a private chat once the bot's threaded mode is
   * on in BotFather, and in a forum where the bot may manage topics.
   */
  public async openChat(
    beside: ProviderReference,
    owner: ProviderReference,
    title: string,
  ): Promise<OpenedChat | undefined> {
    const here = parseTelegramDeliveryTarget(beside);
    const { chatId, destination } = here;
    if (destination.kind !== "chat" && destination.kind !== "topic") return undefined;
    if (!this.isAuthorized(owner)) return undefined;
    const isPrivate = isPersonalChat(here);
    if (isPrivate && this.#bot.botInfo.has_topics_enabled !== true) return undefined;
    // In someone else's private chat the owner would neither see it nor answer it.
    if (isPrivate && chatId !== Number(owner.id)) return undefined;
    const topic = await this.#bot.api.createForumTopic(chatId, title.slice(0, 128));
    const place: TelegramPlace = {
      chatId,
      destination: { kind: "topic", messageThreadId: topic.message_thread_id },
    };
    return {
      key: telegramConversationKey(place),
      title: topic.name,
      target: telegramDeliveryTarget(place),
    };
  }

  /**
   * A poll begun again starts from Telegram's last confirmed offset, so it
   * gets again what the last poll took and did not confirm: at most one batch,
   * of at most 100 updates. Not by the highest id: after a week without
   * updates Telegram picks the next id at random.
   */
  private cameBefore(updateId: number): boolean {
    const key = String(updateId);
    if (this.#seenUpdates.has(key)) return true;
    this.#seenUpdates.add(key);
    trimInsertionOrdered(this.#seenUpdates, rememberedUpdates);
    return false;
  }

  private listen(receiver: TelegramReceiver): void {
    // First of all, and as it came: what the handlers below make of an update, the receiver tells already.
    this.#bot.use(async (context, next) => {
      if (this.cameBefore(context.update.update_id)) return;
      // The bot's own service messages come back, as a topic it opened or a message it pinned.
      if (context.update.message?.from?.id !== context.me.id) {
        const decide = this.#journal.hold(context.update);
        const isOwn = receiver.isOwn(context.update);
        if (isOwn instanceof Promise) void isOwn.then(decide);
        else decide(isOwn);
      }
      await next();
    });
    this.#bot.on("message", async (context) => await receiver.receive(context.message));
    this.#bot.on("guest_message", async (context) => {
      const update: Update & WithReferences = context.update;
      const message: Message & WithReferences = context.guestMessage;
      await receiver.receiveGuest(message, update.reference_messages ?? message.reference_messages);
    });
    this.#bot.on("callback_query", async (context) => await receiver.press(context.callbackQuery));
    this.#bot.on(
      "stopped_message_generation",
      async (context) => await receiver.generationStopped(context.stoppedMessageGeneration),
    );
    this.#bot.on("managed_bot", async ({ managedBot }) => await this.botMade(managedBot));
    this.#bot.catch((error) => {
      this.#logger.error("Telegram middleware failed", error.error, {
        updateId: error.ctx.update.update_id,
      });
    });
  }

  /** Anyone may make a bot by a link to this one: those of people it does not obey stay unused. */
  private async botMade({ user, bot }: ManagedBotUpdated): Promise<void> {
    if (this.#botMade === undefined || !this.#allowedUserIds.has(user.id)) return;
    const made = async (): Promise<string | undefined> =>
      await this.#botMade?.({
        name: bot.first_name,
        username: bot.username ?? String(bot.id),
        token: await this.#bot.api.getManagedBotToken(bot.id),
        ownerId: String(user.id),
      });
    const told = await made().catch((error: unknown) => {
      this.#logger.error("Could not take up a new bot", error, { bot: bot.username });
      return `Could not set up @${bot.username}: ${errorMessage(error)}`;
    });
    if (told === undefined) return;
    const chat: TelegramPlace = { chatId: user.id, destination: { kind: "chat" } };
    await this.publish(telegramDeliveryTarget(chat), { text: told });
  }

  private userId(principal: ProviderReference): number | undefined {
    if (principal.provider !== this.name || principal.resource !== "user") return undefined;
    const userId = /^\d+$/u.test(principal.id) ? Number(principal.id) : Number.NaN;
    return Number.isSafeInteger(userId) ? userId : undefined;
  }

  private commandKeyboard(
    actions: readonly MessageCommandAction[],
  ): InlineKeyboardMarkup | undefined {
    // The only producer is a scheduled run's message ("continue" plus a
    // UUID, ~48 bytes), comfortably inside Telegram's 64-byte callback-data cap.
    const rows = actions.flatMap(({ label, command }) => {
      try {
        const data = encodeCommandAction(command.name, command.args);
        return [[{ text: label.slice(0, 64), callback_data: data }]];
      } catch (error) {
        this.#logger.warn("Dropped a Telegram command action", {
          command: command.name,
          error: errorMessage(error),
        });
        return [];
      }
    });
    return rows.length === 0 ? undefined : { inline_keyboard: rows };
  }
}
