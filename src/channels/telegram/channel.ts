/** The Telegram connector: the bot's connection, and what the core asks of it. */
import { type RunnerHandle, run } from "@grammyjs/runner";
import { Bot } from "grammy";
import type { InlineKeyboardMarkup, Message, Update } from "grammy/types";
import type {
  Inbox,
  LostFile,
  MessageCommandAction,
  MessageResponder,
  MessagingChannel,
  OpenedChat,
  OutboundMessage,
  ProviderReference,
} from "../../core/channel.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { encodeCommandAction } from "../command-actions.js";
import { DraftTraffic } from "./draft-traffic.js";
import type { FileSource } from "./inbound-files.js";
import { uploadLimitMegabytes } from "./limits.js";
import { registerCommands, registerMenuButton } from "./menu.js";
import { isPersonalChat, type TelegramPlace } from "./place.js";
import { TelegramPoster } from "./poster.js";
import { TelegramQuestions } from "./questions.js";
import { waitingOutRateLimits } from "./rate-limit.js";
import { TelegramReceiver } from "./receiver.js";
import {
  parseTelegramDeliveryTarget,
  telegramConversationKey,
  telegramDeliveryTarget,
} from "./references.js";
import { type TelegramAnswering, TelegramResponder } from "./responder.js";

interface WithReferences {
  readonly reference_messages?: readonly Message[];
}

export class TelegramChannel implements MessagingChannel {
  public readonly name = "telegram";
  readonly #bot: Bot;
  readonly #allowedUserIds: ReadonlySet<number>;
  readonly #pollTimeout: number;
  readonly #logger: Logger;
  readonly #files: FileSource;
  readonly #answering: TelegramAnswering;
  #receiver: TelegramReceiver | undefined;
  #runner: RunnerHandle | undefined;

  public constructor(
    token: string,
    apiRoot: string,
    allowedUserIds: ReadonlySet<number>,
    pollTimeout: number,
    attachmentDirectory: string,
    logger: Logger,
  ) {
    this.#allowedUserIds = allowedUserIds;
    this.#pollTimeout = pollTimeout;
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
    await this.#bot.init();
    const { username, supports_guest_queries: guestMode } = this.#bot.botInfo;
    if (username === undefined) throw new Error("Telegram did not say what the bot is called");
    this.#logger.info("Telegram bot connected through grammY", {
      username,
      guestMode: guestMode ?? false,
    });
    await registerCommands(this.#bot.api, this.#logger);

    this.#receiver = new TelegramReceiver({
      inbox,
      botUsername: username,
      allowedUserIds: this.#allowedUserIds,
      files: this.#files,
      answering: this.#answering,
      logger: this.#logger,
    });
    this.listen(this.#receiver);
    this.#runner = run(this.#bot, {
      runner: {
        fetch: {
          timeout: this.#pollTimeout,
          allowed_updates: [
            "message",
            "guest_message",
            "callback_query",
            "stopped_message_generation",
          ],
        },
        retryInterval: "exponential",
        silent: true,
      },
    });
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

  public async stop(): Promise<void> {
    await this.#runner?.stop();
    await this.#receiver?.finish();
    await this.#answering.questions.closeAll();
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

  private listen(receiver: TelegramReceiver): void {
    this.#bot.on("message", async (context) => await receiver.receive(context.message));
    this.#bot.on("guest_message", async (context) => {
      const update: Update & WithReferences = context.update;
      const message: Message & WithReferences = context.guestMessage;
      await receiver.receiveGuest(message, update.reference_messages ?? message.reference_messages);
    });
    this.#bot.on("callback_query", async (context) => await receiver.press(context.callbackQuery));
    this.#bot.on("stopped_message_generation", async (context) => {
      await receiver.generationStopped(context.stoppedMessageGeneration, context.update.update_id);
    });
    this.#bot.catch((error) => {
      this.#logger.error("Telegram middleware failed", error.error, {
        updateId: error.ctx.update.update_id,
      });
    });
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
