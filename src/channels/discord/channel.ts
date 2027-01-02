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
import type { BotConfig } from "../../config/env.js";
import type { Access } from "../../core/access.js";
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
import { type CommandReading, notLetInText, readCommand, takesBack } from "../../core/commands.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { untilAnswered } from "../connect.js";
import type { Journal } from "../journal.js";
import { idList } from "../native-ids.js";
import type { ChannelParts } from "../parts.js";
import { type DiscordMessagingApi, discordMessagingApi } from "./api.js";
import {
  chatFor,
  type DiscordChat,
  discordAddress,
  discordChannelOf,
  discordChatKey,
  discordThreadName,
  isLetIn,
  threadPermissions,
} from "./chat.js";
import { menuCommands } from "./commands.js";
import { DiscordDirectory, knownPerson } from "./directory.js";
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
import { commandRow, DiscordPoster } from "./post.js";
import { DiscordQuestions } from "./questions.js";
import { discordDeliveryTarget, parseDiscordDeliveryTarget } from "./references.js";
import { DiscordResponder, type ReplyChat } from "./reply.js";

/** Of one request, its files included: 20 MB take a slow line longer than discord.js waits by itself. */
const requestTimeoutMs = 120_000;

export class DiscordChannel implements MessagingChannel {
  public readonly name = "discord";
  public readonly directory: DiscordDirectory;
  readonly #client: Client;
  readonly #api: DiscordMessagingApi;
  readonly #botToken: string;
  public readonly access: Access;
  readonly #attachmentDirectory: string;
  readonly #logger: Logger;
  readonly #questions: DiscordQuestions;
  readonly #interactions: DiscordInteractions;
  readonly #dispatches: DiscordDispatches;
  readonly #journal: Journal;
  #inbox: Inbox | undefined;

  public constructor(
    { botToken }: BotConfig,
    { access, attachmentDirectory, journal, logger }: ChannelParts,
  ) {
    this.#journal = journal;
    this.#botToken = botToken;
    this.access = access;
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
    this.directory = new DiscordDirectory(this.#client);
    this.#api = discordMessagingApi(this.#client);
    this.#dispatches = new DiscordDispatches(journal, this.#client, logger);
    this.#questions = new DiscordQuestions(this.#api, logger);
    this.#interactions = new DiscordInteractions({
      client: this.#client,
      questions: this.#questions,
      logger,
      letsIn: (userId, place) => isLetIn(this.access, userId, place),
      responder: (chat, personName) => this.respond(chat, personName),
      take: async (channelId, command, read) =>
        await this.#inbox?.take(discordChatKey(channelId), read, { isUrgent: takesBack(command) }),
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
    });
  }

  public async letsIn(person: ProviderReference, target: ProviderReference): Promise<boolean> {
    if (person.provider !== this.name || person.resource !== "user") return false;
    const { id } = person;
    if (isLetIn(this.access, id, { guildId: null, channel: null })) return true;
    try {
      const channel = await this.#client.channels.fetch(parseDiscordDeliveryTarget(target));
      if (channel === null || channel.isDMBased()) return false;
      return isLetIn(this.access, id, { guildId: channel.guildId, channel });
    } catch (error) {
      if (error instanceof DiscordAPIError) return false;
      throw error;
    }
  }

  public async publish(
    target: ProviderReference,
    { text, attachments, action }: OutboundMessage,
  ): Promise<readonly LostFile[]> {
    const poster = new DiscordPoster(this.#api, parseDiscordDeliveryTarget(target), this.#logger);
    const buttons = action === undefined ? undefined : [commandRow(action)];
    return await poster.post(text, attachments, buttons);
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
    if (!(await this.letsIn(owner, beside))) return undefined;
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

  /**
   * The client is left as it is until the process ends. Without it nothing can
   * be said any more in a chat, and what is written to the bot meanwhile would
   * be lost: Discord keeps nothing for when it is back.
   */
  public async stop(): Promise<void> {
    await this.#inbox?.settled();
    await this.#questions.closeAll();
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
      this.#dispatches.decided(interaction.id, this.#interactions.take(interaction));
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

  /**
   * Whether the message is Wirebot's is known before the first await: the
   * journal waits on it. None comes twice: one that Discord sends again is in
   * discord.js's cache, and it gives nobody a message from there.
   */
  private async handleMessage(message: Message): Promise<void> {
    const inbox = this.#inbox;
    if (inbox === undefined) {
      this.#dispatches.decided(message.id, false);
      return;
    }
    // While a question may be answered in writing, what the person writes there is to the bot.
    const answers =
      isFromPerson(message) && inbox.awaits(discordChatKey(message.channelId), message.author.id);
    const taken = this.takes(message, answers);
    this.#dispatches.decided(message.id, taken);
    if (!taken) return;
    const written = writtenText(message);
    const reading = readCommand(parseDiscordCommand(written), carriesMedia(message));
    // A message that opens a thread shares its id, and so its place in the queue, with the thread.
    const opensThread = message.inGuild() && !message.channel.isThread() && !answers;
    await inbox.take(
      discordChatKey(opensThread ? message.id : message.channelId),
      async () => await this.read(message, answers, { ...reading, written }),
      { isUrgent: reading.urgent },
    );
  }

  private takes(message: Message, answers: boolean): boolean {
    if (!answers && !isToBot(message)) return false;
    const userId = message.author.id;
    if (isLetIn(this.access, userId, message)) return true;
    this.#logger.warn("Ignored Discord message from unauthorized user", { userId });
    if (message.channel.isDMBased()) {
      this.access.note(knownPerson(message.author));
      message.reply(notLetInText).catch((error: unknown) => {
        this.#logger.debug("Could not tell them so", { error: errorMessage(error) });
      });
    }
    return false;
  }

  /** The message as the core takes it; undefined when it has no chat to be answered in. */
  private async read(
    message: Message,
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
      responder: this.respond({ ...chat, userId }, displayName),
      ...(command === undefined ? {} : { command }),
      ...content,
      context: { ...context, ...messageIds(message, chat.channelId) },
    };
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
}
