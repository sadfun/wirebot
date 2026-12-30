/**
 * The Discord connector: a client on Discord's Gateway that brings the core
 * the messages and commands to the bot, in the order they came, and answers
 * where they stand.
 */
import {
  ChannelType,
  Client,
  DiscordAPIError,
  Events,
  GatewayIntentBits,
  type Message,
  Partials,
  Routes,
} from "discord.js";
import type { DiscordConfig } from "../../config/env.js";
import type {
  InboundMessage,
  Inbox,
  LostFile,
  MessageResponder,
  MessagingChannel,
  NamedChat,
  OpenedChat,
  OutboundMessage,
  ProviderReference,
} from "../../core/channel.js";
import {
  type CommandReading,
  instanceAdminOnlyText,
  privateChatOnlyText,
  readCommand,
  takesBack,
} from "../../core/commands.js";
import { trimInsertionOrdered } from "../../shared/collections.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { ArrivalQueue } from "../arrivals.js";
import { untilAnswered } from "../connect.js";
import type { Journal } from "../journal.js";
import { idList } from "../native-ids.js";
import { type DiscordMessagingApi, discordMessagingApi } from "./api.js";
import {
  chatFor,
  type DiscordChat,
  discordAddress,
  discordChannelOf,
  discordChatKey,
  discordThreadName,
  threadPermissions,
} from "./chat.js";
import { menuCommands } from "./commands.js";
import { DiscordConfigUi, type SettingsAccess } from "./config-ui.js";
import { DiscordDispatches } from "./dispatches.js";
import { messageIds, readIncoming } from "./incoming.js";
import { DiscordInteractions } from "./interactions.js";
import {
  carriesMedia,
  discordDisplayName,
  isFromPerson,
  isToBot,
  parseDiscordCommand,
  writtenText,
} from "./message.js";
import { DiscordQuestions } from "./questions.js";
import { discordDeliveryTarget, parseDiscordDeliveryTarget } from "./references.js";
import { DiscordResponder, publishDiscordMessage, type ReplyChat } from "./reply.js";

const recentEventLimit = 1_000;
/** Of one request, its files included: 20 MB take a slow line longer than discord.js waits by itself. */
const requestTimeoutMs = 120_000;

export class DiscordChannel implements MessagingChannel {
  public readonly name = "discord";
  readonly #client: Client;
  readonly #api: DiscordMessagingApi;
  readonly #botToken: string;
  readonly #allowedUserIds: ReadonlySet<string>;
  readonly #adminUserIds: ReadonlySet<string> | undefined;
  readonly #attachmentDirectory: string;
  readonly #logger: Logger;
  readonly #configUi: DiscordConfigUi | undefined;
  readonly #questions: DiscordQuestions;
  readonly #interactions: DiscordInteractions;
  readonly #dispatches: DiscordDispatches;
  readonly #journal: Journal;
  readonly #recentEvents = new Set<string>();
  readonly #arrivals = new ArrivalQueue(async (message) => await this.deliver(message));
  #inbox: Inbox | undefined;
  #botUserId: string | undefined;

  public constructor(
    config: DiscordConfig,
    attachmentDirectory: string,
    journal: Journal,
    logger: Logger,
    configAccess?: SettingsAccess,
  ) {
    this.#journal = journal;
    this.#botToken = config.botToken;
    this.#allowedUserIds = config.allowedUserIds;
    this.#adminUserIds = config.adminUserIds;
    this.#attachmentDirectory = attachmentDirectory;
    this.#logger = logger;
    this.#client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.MessageContent,
        // For the journal alone: the connector does nothing with reactions.
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.DirectMessageReactions,
      ],
      partials: [Partials.Channel],
      allowedMentions: { parse: [], repliedUser: false },
      failIfNotExists: false,
      rest: { timeout: requestTimeoutMs },
      // A request repeated after a lost answer posts nothing twice.
      enforceNonce: true,
    });
    this.#api = discordMessagingApi(this.#client);
    this.#dispatches = new DiscordDispatches(journal, this.#client, logger);
    this.#questions = new DiscordQuestions(this.#api, logger);
    this.#configUi =
      configAccess === undefined
        ? undefined
        : new DiscordConfigUi(
            this.#api,
            configAccess,
            logger.child({ component: "discord-config" }),
          );
    this.#interactions = new DiscordInteractions({
      client: this.#client,
      questions: this.#questions,
      configUi: this.#configUi,
      logger,
      isAllowed: (userId) => this.#allowedUserIds.has(userId),
      isAdmin: (userId) => this.isAdmin(userId),
      responder: (chat, personName) => this.respond(chat, personName),
      receive: async (channelId, command, read) =>
        await this.receive(channelId, takesBack(command), read),
      suggest: async (address, command, typed) =>
        (await this.#inbox?.suggest(address, command, typed)) ?? [],
    });
    this.listen();
  }

  public async start(inbox: Inbox, ending: AbortSignal): Promise<void> {
    this.#inbox = inbox;
    // A login that fails ends the client for good, so what it asks first is asked before it.
    this.#client.rest.setToken(this.#botToken);
    await untilAnswered(
      async () => await this.#client.rest.get(Routes.gatewayBot()),
      (error) => error instanceof DiscordAPIError,
      ending,
      this.#logger,
    );
    const ready = new Promise<Client<true>>((resolve) => {
      this.#client.once(Events.ClientReady, resolve);
    });
    await this.#client.login(this.#botToken);
    const client = this.#client.isReady() ? this.#client : await ready;
    this.#botUserId = client.user.id;
    // The list replaces the one of before, whatever was on it.
    await client.application.commands.set(menuCommands()).catch((error: unknown) => {
      this.#logger.warn("Could not register Discord application commands", {
        error: errorMessage(error),
      });
    });
    this.#logger.info("Discord bot connected", {
      botUserId: client.user.id,
      botName: client.user.username,
      guilds: client.guilds.cache.size,
      authorization: "allowlist",
    });
  }

  public isAuthorized(principal: ProviderReference): boolean {
    return (
      principal.provider === this.name &&
      principal.resource === "user" &&
      this.#allowedUserIds.has(principal.id)
    );
  }

  public async isAuthorizedAdmin(principal: ProviderReference): Promise<boolean> {
    return (await this.isAuthorized(principal)) && this.isAdmin(principal.id);
  }

  public async publish(
    target: ProviderReference,
    message: OutboundMessage,
  ): Promise<readonly LostFile[]> {
    const channelId = parseDiscordDeliveryTarget(target);
    return await publishDiscordMessage(this.#api, channelId, message, this.#logger);
  }

  public responder(target: ProviderReference, person: ProviderReference): MessageResponder {
    return this.respond({ channelId: parseDiscordDeliveryTarget(target), userId: person.id });
  }

  /**
   * A new public thread in the server channel the chat is in, as a mention
   * there starts one. A direct message has no threads, and a private
   * thread's work stays where only its members see it.
   */
  public async openChat(
    beside: ProviderReference,
    owner: ProviderReference,
    title: string,
  ): Promise<OpenedChat | undefined> {
    if (!this.isAuthorized(owner)) return undefined;
    const chat = await this.#client.channels.fetch(parseDiscordDeliveryTarget(beside));
    if (chat?.type === ChannelType.PrivateThread) return undefined;
    const parent = chat?.isThread() === true ? chat.parent : chat;
    const me = this.#client.user;
    if (parent?.type !== ChannelType.GuildText || me === null) return undefined;
    if (parent.permissionsFor(me)?.has(threadPermissions) !== true) return undefined;
    const thread = await parent.threads.create({
      name: discordThreadName(title),
      reason: "A task one agent handed another",
    });
    return {
      key: discordChatKey(thread.id),
      title: thread.name,
      target: discordDeliveryTarget(thread.id),
    };
  }

  /** A channel, a thread or a direct chat, by its snowflake. */
  public named(id: string): NamedChat | undefined {
    if (!/^\d{15,20}$/u.test(id)) return undefined;
    return { key: discordChatKey(id), target: discordDeliveryTarget(id) };
  }

  /** A channel, a thread or a direct chat, as Discord's API names it. */
  public idsOf(key: string): string | undefined {
    const channelId = discordChannelOf(key);
    return channelId === undefined ? undefined : idList([["channel_id", channelId]]);
  }

  public get botName(): string | undefined {
    const name = this.#client.user?.username;
    return name === undefined ? undefined : `@${name}`;
  }

  public async stop(): Promise<void> {
    this.#inbox = undefined;
    await this.#questions.closeAll();
    await this.#client.destroy();
    this.#dispatches.settle();
    await this.#journal.settled();
  }

  private listen(): void {
    this.#dispatches.listen();
    this.#client.on(Events.MessageCreate, (message) => {
      void this.handleMessage(message).catch((error: unknown) => {
        this.#logger.error("Discord message handling failed", error, { messageId: message.id });
      });
    });
    this.#client.on(Events.InteractionCreate, (interaction) => {
      const again = this.wasRecentlyProcessed(`interaction:${interaction.id}`);
      this.#dispatches.decided(
        interaction.id,
        again ? undefined : this.#interactions.take(interaction),
      );
    });
    this.#client.on(Events.Error, (error) => {
      this.#logger.error("Discord client error", error);
    });
    this.#client.on(Events.ShardError, (error, shardId) => {
      this.#logger.error("Discord gateway shard error", error, { shardId });
    });
    this.#client.on(Events.Warn, (warning) => {
      this.#logger.debug("Discord client warning", { warning });
    });
  }

  /** Whether the message is Wirebot's is known before the first await: the journal waits on it. */
  private async handleMessage(message: Message): Promise<void> {
    const botUserId = this.#botUserId;
    if (this.#inbox === undefined || botUserId === undefined) {
      this.#dispatches.decided(message.id, false);
      return;
    }
    if (this.wasRecentlyProcessed(`message:${message.channelId}:${message.id}`)) {
      this.#dispatches.decided(message.id, undefined);
      return;
    }
    // While a question may be answered in writing, what the person writes there is to the bot.
    const answers =
      isFromPerson(message) && this.#questions.takesWriting(message.author.id, message.channelId);
    const taken = this.takes(message, botUserId, answers);
    this.#dispatches.decided(message.id, taken);
    if (!taken) return;
    const written = writtenText(message, botUserId);
    const reading = readCommand(parseDiscordCommand(written), carriesMedia(message));
    // A message that opens a thread shares its id, and so its place in the queue, with the thread.
    const opensThread = message.inGuild() && !message.channel.isThread() && !answers;
    await this.receive(
      opensThread ? message.id : message.channelId,
      reading.urgent,
      async () => await this.read(message, botUserId, answers, { ...reading, written }),
    );
  }

  private takes(message: Message, botUserId: string, answers: boolean): boolean {
    if (!answers && !isToBot(message, botUserId)) return false;
    const userId = message.author.id;
    if (this.#allowedUserIds.has(userId)) return true;
    this.#logger.warn("Ignored Discord message from unauthorized user", { userId });
    return false;
  }

  /** The message as the core takes it; undefined when it has no chat to be answered in. */
  private async read(
    message: Message,
    botUserId: string,
    answers: boolean,
    { written, command, whole }: CommandReading & { readonly written: string },
  ): Promise<InboundMessage | undefined> {
    // A question asked in a channel is answered in it, in no thread of its own.
    const chat: DiscordChat | undefined = answers
      ? { channelId: message.channelId, replyToMessageId: message.id }
      : await chatFor(message, written, command?.name, this.#logger);
    if (chat === undefined) return undefined;
    // Files take a moment to read, in which the person sees the bot has the message.
    void this.#api.sendTyping(chat.channelId).catch(() => undefined);
    const userId = message.author.id;
    const displayName = discordDisplayName(message);
    const isPrivate = message.channel.isDMBased();
    const { context, ...content } = whole
      ? await readIncoming(message, {
          botUserId,
          attachmentDirectory: this.#attachmentDirectory,
          logger: this.#logger,
        })
      : { text: written, attachments: [], context: {} };
    return {
      address: discordAddress(this.#client, chat.channelId, isPrivate, displayName),
      sender: { id: userId, displayName },
      acknowledge: async () => {
        await message.react("👀");
      },
      isAdmin: this.isAdmin(userId),
      responder: this.respond({ ...chat, userId }, displayName),
      ...(command === undefined ? {} : { command }),
      ...content,
      context: { ...context, ...messageIds(message, chat.channelId) },
    };
  }

  /** Read a chat's next message or command and give it to the core. */
  private async receive(
    channelId: string,
    urgent: boolean,
    read: () => Promise<InboundMessage | undefined>,
  ): Promise<void> {
    const chat = discordChatKey(channelId);
    const arrival = this.#inbox?.arriving(chat);
    if (arrival === undefined) return;
    if (urgent) await this.#arrivals.takeNow(chat, arrival, read);
    else await this.#arrivals.take(chat, arrival, read);
  }

  private async deliver(inbound: InboundMessage): Promise<void> {
    const inbox = this.#inbox;
    if (inbox === undefined) return;
    const { command, sender, address } = inbound;
    this.#logger.info("Discord message received", {
      userId: sender.id,
      userName: sender.displayName,
      conversation: address.key,
      ...(command === undefined ? {} : { command: command.name }),
      chars: inbound.text.length,
      attachments: inbound.attachments.length,
    });
    try {
      if (command?.name === "config" && this.#configUi !== undefined) {
        await this.openConfig(inbound, this.#configUi);
      } else {
        await inbox.received(inbound);
      }
    } catch (error) {
      this.#logger.error("Discord message handler failed", error, {
        conversation: inbound.address.key,
      });
      await inbound.responder
        .sendText(`Bridge error: ${errorMessage(error)}`)
        .catch(() => undefined);
    }
  }

  /** The bridge never sees this command, so its gates cannot apply here. */
  private async openConfig(inbound: InboundMessage, configUi: DiscordConfigUi): Promise<void> {
    const { address, responder } = inbound;
    if (!inbound.isAdmin) {
      await responder.sendText(instanceAdminOnlyText);
      return;
    }
    if (!address.isPrivate || address.deliveryTarget === undefined) {
      await responder.sendText(privateChatOnlyText);
      return;
    }
    await configUi.open(parseDiscordDeliveryTarget(address.deliveryTarget));
  }

  private respond(chat: ReplyChat, personName?: string): DiscordResponder {
    return new DiscordResponder({
      ...chat,
      api: this.#api,
      questions: this.#questions,
      logger: this.#logger.child({
        userId: chat.userId,
        ...(personName === undefined ? {} : { userName: personName }),
        conversation: discordChatKey(chat.channelId),
      }),
    });
  }

  private isAdmin(userId: string): boolean {
    return this.#adminUserIds === undefined || this.#adminUserIds.has(userId);
  }

  private wasRecentlyProcessed(key: string): boolean {
    if (this.#recentEvents.has(key)) return true;
    this.#recentEvents.add(key);
    trimInsertionOrdered(this.#recentEvents, recentEventLimit);
    return false;
  }
}
