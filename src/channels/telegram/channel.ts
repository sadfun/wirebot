/** The Telegram connector: the bot's connection, and what the core asks of it. */
import { Bot } from "grammy";
import type { InlineKeyboardMarkup, Message, Update } from "grammy/types";
import type { TelegramConfig } from "../../config/env.js";
import type { Access } from "../../core/access.js";
import type {
  Inbox,
  LostFile,
  MessageCommandAction,
  MessageResponder,
  MessagingChannel,
  NamedChat,
  OpenedChat,
  OutboundMessage,
  ProviderReference,
} from "../../core/channel.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { encodeCommandAction } from "../command-actions.js";
import { untilAnswered } from "../connect.js";
import type { Journal } from "../journal.js";
import { idList } from "../native-ids.js";
import type { ChannelParts } from "../parts.js";
import { knownChat, TelegramDirectory } from "./directory.js";
import { DraftTraffic } from "./draft-traffic.js";
import type { FileSource } from "./inbound-files.js";
import { uploadLimitMegabytes } from "./limits.js";
import { registerCommands, registerMenuButton } from "./menu.js";
import { isPersonalChat, type TelegramPlace, telegramChatIds } from "./place.js";
import { TelegramPoster } from "./poster.js";
import { TelegramQuestions } from "./questions.js";
import { waitingOutRateLimits } from "./rate-limit.js";
import { isLetIn, TelegramReceiver } from "./receiver.js";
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

/** How long Telegram holds a poll that has nothing to bring. */
const pollSeconds = 30;
/** Edits, channel posts, reactions and the bot's own membership are for the journal alone. */
const allowedUpdates = [
  "message",
  "edited_message",
  "channel_post",
  "edited_channel_post",
  "guest_message",
  "callback_query",
  "message_reaction",
  "my_chat_member",
  "stopped_message_generation",
] as const;

export class TelegramChannel implements MessagingChannel {
  public readonly name = "telegram";
  public readonly directory: TelegramDirectory;
  readonly #bot: Bot;
  public readonly access: Access;
  readonly #logger: Logger;
  readonly #files: FileSource;
  readonly #answering: TelegramAnswering;
  readonly #journal: Journal;
  readonly #stopped = new AbortController();
  #receiver: TelegramReceiver | undefined;
  #polling: Promise<void> | undefined;

  public constructor(
    { botToken, apiBase: apiRoot }: TelegramConfig,
    { access, attachmentDirectory, journal, logger }: ChannelParts,
  ) {
    this.access = access;
    this.#journal = journal;
    this.#logger = logger;
    this.#bot = new Bot(botToken, { client: { apiRoot } });
    const { api } = this.#bot;
    api.config.use(waitingOutRateLimits(logger));
    this.#files = { api, apiRoot, botToken, directory: attachmentDirectory };
    this.directory = new TelegramDirectory(this.#files, access);
    const traffic = new DraftTraffic();
    this.#answering = {
      api,
      poster: new TelegramPoster(api, uploadLimitMegabytes(apiRoot), logger),
      traffic,
      questions: new TelegramQuestions(api, traffic, logger),
      logger,
    };
  }

  public async start(inbox: Inbox, ending: AbortSignal): Promise<void> {
    await this.#bot.init(ending as Parameters<Bot["init"]>[0]);
    const { username, supports_guest_queries: guestMode } = this.#bot.botInfo;
    if (username === undefined) throw new Error("Telegram did not say what the bot is called");
    this.#logger.info("Telegram bot connected through grammY", {
      username,
      guestMode: guestMode ?? false,
    });
    await registerCommands(this.#bot.api, this.#logger);
    ending.throwIfAborted();

    this.#receiver = new TelegramReceiver({
      inbox,
      botUsername: username,
      access: this.access,
      files: this.#files,
      answering: this.#answering,
      logger: this.#logger,
    });
    this.listen(this.#receiver);
    this.#polling = this.poll().catch(() => undefined);
  }

  /** Point the button beside the message field at the web app, or at the commands where there is none. */
  public async webAppAt(url: string | undefined): Promise<void> {
    const miniApp = url === undefined ? undefined : `${url}/miniapp`;
    const { owner } = this.access;
    await registerMenuButton(
      this.#bot.api,
      owner === undefined ? undefined : Number(owner),
      miniApp,
      this.#logger,
    );
  }

  public letsIn(person: ProviderReference, target: ProviderReference): boolean {
    const userId = this.userId(person);
    if (userId === undefined) return false;
    return isLetIn(this.access, userId, parseTelegramDeliveryTarget(target).chatId);
  }

  public async stop(): Promise<void> {
    this.#stopped.abort();
    await this.#polling;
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
    if (!this.letsIn(owner, beside)) return undefined;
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

  /** Telegram's updates until the connector stops, each handled at once, beside the others. */
  private async poll(): Promise<void> {
    const { api } = this.#bot;
    const { signal } = this.#stopped;
    for (let offset = 0; ; ) {
      const ask = async (): Promise<Update[]> =>
        await api.getUpdates(
          { offset, timeout: pollSeconds, allowed_updates: allowedUpdates },
          signal as Parameters<typeof api.getUpdates>[1],
        );
      // Another reader of the updates, a webhook or a refused token may go as it came: none ends Wirebot.
      for (const update of await untilAnswered(ask, () => false, signal, this.#logger)) {
        offset = update.update_id + 1;
        void this.#bot.handleUpdate(update).catch((error: unknown) => {
          this.#logger.error("Could not handle a Telegram update", error, {
            updateId: update.update_id,
          });
        });
      }
    }
  }

  private listen(receiver: TelegramReceiver): void {
    // First of all, and as it came: what the handlers below make of an update, the receiver tells already.
    this.#bot.use(async (context, next) => {
      if (context.message !== undefined && this.directory.take(context.message)) {
        this.#journal.write(context.update, true);
        return;
      }
      // Telegram does not list the groups a bot is in: each is known by what comes from it, the bot's own joining first.
      const chat = context.chat === undefined ? undefined : knownChat(context.chat);
      if (chat?.kind === "chat") this.access.note(chat);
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
