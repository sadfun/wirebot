import {
  type ButtonInteraction,
  ChannelType,
  type ChatInputCommandInteraction,
  Client,
  Events,
  GatewayIntentBits,
  type Interaction,
  type Message,
  MessageFlags,
  Partials,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type StringSelectMenuInteraction,
} from "discord.js";
import type { DiscordConfig } from "../../config/env.js";
import type {
  ChoiceOption,
  InboundMessage,
  ListedChannel,
  MessageContext,
  MessageHandler,
  MessagingChannel,
  OpenedChat,
  OutboundMessage,
  ProviderReference,
} from "../../core/channel.js";
import {
  botCommands,
  instanceAdminCommands,
  instanceAdminOnlyText,
  isConversationCommand,
} from "../../core/commands.js";
import { trimInsertionOrdered } from "../../shared/collections.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { PendingChoices } from "../choices.js";
import { decodeCommandAction } from "../command-actions.js";
import { reactToDiscordMessage } from "../reactions.js";
import { DiscordConfigUi, discordConfigActionPrefix, type SettingsAccess } from "./config-ui.js";
import {
  discordDisplayName,
  discordTextContent,
  discordThreadName,
  formatDiscordThreadContext,
  hasDiscordMedia,
  parseDiscordCommand,
  routeDiscordMessage,
  withDiscordMediaNotices,
} from "./message.js";
import { discordDeliveryTarget, parseDiscordDeliveryTarget } from "./references.js";
import {
  choicePromptText,
  choiceRows,
  type DiscordInitialReply,
  type DiscordMessagingApi,
  DiscordResponder,
  publishDiscordMessage,
} from "./reply.js";

interface DiscordChoiceContext {
  readonly channelId: string;
  readonly messageId: string;
  readonly baseText: string;
}

interface DiscordReplyRoute {
  readonly channelId: string;
  readonly replyToMessageId?: string;
}

const recentEventLimit = 1_000;
const engagedThreadLimit = 500;

export class DiscordChannel implements MessagingChannel {
  public readonly name = "discord";
  readonly #client: Client;
  readonly #api: DiscordMessagingApi;
  readonly #botToken: string;
  readonly #allowedUserIds: ReadonlySet<string>;
  readonly #adminUserIds: ReadonlySet<string> | undefined;
  readonly #logger: Logger;
  readonly #configUi: DiscordConfigUi | undefined;
  readonly #pendingChoices = new PendingChoices<DiscordChoiceContext>(async (entry, status) => {
    await this.#api.updateMessage({
      channelId: entry.context.channelId,
      messageId: entry.context.messageId,
      content: `${entry.context.baseText}\n\n→ ${status}`.slice(0, 2_000),
      components: choiceRows(entry.token, entry.options, true),
    });
  });
  readonly #recentEvents = new Set<string>();
  readonly #engagedThreads = new Set<string>();
  #handler: MessageHandler | undefined;
  #botUserId: string | undefined;

  public constructor(config: DiscordConfig, logger: Logger, configAccess?: SettingsAccess) {
    this.#botToken = config.botToken;
    this.#allowedUserIds = config.allowedUserIds;
    this.#adminUserIds = config.adminUserIds;
    this.#logger = logger;
    this.#client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.MessageContent,
      ],
      partials: [Partials.Channel],
      allowedMentions: { parse: [], repliedUser: false },
      failIfNotExists: false,
    });
    this.#api = discordMessagingApi(this.#client);
    this.#configUi =
      configAccess === undefined
        ? undefined
        : new DiscordConfigUi(
            this.#api,
            configAccess,
            logger.child({ component: "discord-config" }),
          );
    this.#client.on(Events.MessageCreate, (message) => {
      void this.handleMessage(message).catch((error: unknown) => {
        this.#logger.error("Discord message handling failed", error, { messageId: message.id });
      });
    });
    this.#client.on(Events.InteractionCreate, (interaction) => {
      void this.handleInteraction(interaction).catch(async (error: unknown) => {
        this.#logger.error("Discord interaction handling failed", error, {
          interactionId: interaction.id,
        });
        await this.replyInteractionError(interaction, error);
      });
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

  public async start(handler: MessageHandler): Promise<void> {
    this.#handler = handler;
    const ready = new Promise<Client<true>>((resolve) => {
      this.#client.once(Events.ClientReady, resolve);
    });
    await this.#client.login(this.#botToken);
    const client = this.#client.isReady() ? this.#client : await ready;
    this.#botUserId = client.user.id;
    await this.registerCommands(client).catch((error: unknown) => {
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
    targetReference: ProviderReference,
    message: OutboundMessage,
  ): Promise<void> {
    const channelId = parseDiscordDeliveryTarget(targetReference);
    await publishDiscordMessage(this.#api, channelId, message, this.#logger);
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
    const allowed = parent
      .permissionsFor(me)
      ?.has([PermissionFlagsBits.CreatePublicThreads, PermissionFlagsBits.SendMessagesInThreads]);
    if (allowed !== true) return undefined;
    const thread = await parent.threads.create({
      name: discordThreadName(title),
      reason: "A task one agent handed another",
    });
    this.rememberEngagedThread(thread.id);
    return {
      key: `discord:${thread.id}`,
      title: thread.name,
      target: discordDeliveryTarget(thread.id),
      responder: this.responder(thread.id, owner.id, undefined, owner.id),
    };
  }

  /** The server text channels the bot can post in. */
  public async channels(): Promise<readonly ListedChannel[]> {
    const me = this.#client.user;
    if (me === null) return [];
    return [...this.#client.channels.cache.values()].flatMap((channel): ListedChannel[] =>
      (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement) &&
      channel
        .permissionsFor(me)
        ?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]) === true
        ? [
            {
              key: `discord:${channel.id}`,
              title: `${channel.guild.name} › #${channel.name}`,
              target: discordDeliveryTarget(channel.id),
            },
          ]
        : [],
    );
  }

  public async stop(): Promise<void> {
    this.#handler = undefined;
    await this.#pendingChoices.declineAll("Request cancelled");
    await this.#client.destroy();
  }

  /** What people call a chat: the person for a direct chat, the thread or channel otherwise. */
  private chatTitle(channelId: string, direct: boolean, personName: string): string | undefined {
    if (direct) return personName;
    const channel = this.#client.channels.cache.get(channelId);
    if (channel === undefined || channel.isDMBased() || !("guild" in channel)) return undefined;
    const parent =
      channel.isThread() && channel.parent !== null ? ` › #${channel.parent.name}` : "";
    const name = channel.isThread() ? ` › ${channel.name}` : ` › #${channel.name}`;
    return `${channel.guild.name}${parent}${name}`;
  }

  private async registerCommands(client: Client<true>): Promise<void> {
    const command = new SlashCommandBuilder()
      .setName("wirebot")
      .setDescription("Talk to and manage Wirebot");
    for (const entry of botCommands) {
      command.addSubcommand((subcommand) =>
        subcommand.setName(entry.command).setDescription(entry.menuDescription),
      );
    }
    // Discord upserts global commands by name, so a plain create also updates.
    await client.application.commands.create(command.toJSON());
  }

  private async handleMessage(message: Message): Promise<void> {
    const handler = this.#handler;
    const botUserId = this.#botUserId;
    if (handler === undefined || botUserId === undefined) return;
    if (this.wasRecentlyProcessed(`message:${message.channelId}:${message.id}`)) return;
    const route = routeDiscordMessage(message, botUserId);
    if (route === undefined) return;
    const userId = message.author.id;
    if (!this.#allowedUserIds.has(userId)) {
      this.#logger.warn("Ignored Discord message from unauthorized user", { userId });
      return;
    }

    const rawText = discordTextContent(message, botUserId);
    const displayName = discordDisplayName(message);
    if (rawText.length === 0 && hasDiscordMedia(message)) {
      const responder = this.responder(message.channelId, userId, message.id, displayName);
      await responder.sendText(
        "This Discord connector is text-only. Add a text description or paste the relevant content into your message.",
      );
      return;
    }

    const command = parseDiscordCommand(rawText);
    const replyRoute = await this.replyChannel(message, command?.name, rawText);
    if (replyRoute === undefined) return;
    const responder = this.responder(
      replyRoute.channelId,
      userId,
      replyRoute.replyToMessageId,
      displayName,
    );
    const baseText = withDiscordMediaNotices(message, rawText);
    if (baseText.length === 0) return;
    const context = await this.threadContext(message, botUserId, command);
    const inbound: InboundMessage = {
      id: message.id,
      address: {
        channel: this.name,
        key: `discord:${replyRoute.channelId}`,
        isPrivate: route.isPrivate,
        isGuest: false,
        deliveryTarget: discordDeliveryTarget(replyRoute.channelId),
        title: this.chatTitle(replyRoute.channelId, route.isPrivate, displayName),
      },
      react: (reaction) => reactToDiscordMessage(message, reaction),
      sender: { id: userId, displayName },
      text: baseText,
      ...(command === undefined ? {} : { command }),
      ...(context === undefined ? {} : { context }),
      attachments: [],
      isAdmin: this.isAdmin(userId),
      responder,
    };
    await this.dispatch(inbound, userId, replyRoute.channelId);
  }

  private async replyChannel(
    message: Message,
    commandName: string | undefined,
    rawText: string,
  ): Promise<DiscordReplyRoute | undefined> {
    if (!message.inGuild()) {
      return { channelId: message.channelId, replyToMessageId: message.id };
    }
    if (message.channel.isThread()) {
      if (!message.channel.sendable) {
        await this.notifyThreadRequired(message);
        return undefined;
      }
      return { channelId: message.channelId, replyToMessageId: message.id };
    }
    if (commandName !== undefined && instanceAdminCommands.has(commandName)) {
      return { channelId: message.channelId, replyToMessageId: message.id };
    }
    if (
      message.channel.type !== ChannelType.GuildText &&
      message.channel.type !== ChannelType.GuildAnnouncement
    ) {
      await this.notifyThreadRequired(message);
      return undefined;
    }
    try {
      const existing = message.thread;
      if (existing === null) {
        const clientUser = this.#client.user;
        const permissions = clientUser === null ? null : message.channel.permissionsFor(clientUser);
        if (
          permissions?.has([
            PermissionFlagsBits.CreatePublicThreads,
            PermissionFlagsBits.SendMessagesInThreads,
          ]) !== true
        ) {
          await this.notifyThreadRequired(message);
          return undefined;
        }
      }
      const thread =
        existing ??
        (await message.startThread({
          name: discordThreadName(rawText),
          reason: "Keep this Wirebot task isolated from the surrounding channel",
        }));
      if (!thread.sendable) {
        await this.notifyThreadRequired(message);
        return undefined;
      }
      this.rememberEngagedThread(thread.id);
      return { channelId: thread.id };
    } catch (error) {
      this.#logger.warn("Could not create an isolated Discord thread", {
        channelId: message.channelId,
        error: errorMessage(error),
      });
      await this.notifyThreadRequired(message);
      return undefined;
    }
  }

  private async notifyThreadRequired(message: Message): Promise<void> {
    const content =
      "I need a usable Discord thread to keep conversations apart. Grant Create Public Threads and Send Messages in Threads, or mention me inside an unlocked thread where I can reply.";
    const privateThread =
      message.channel.isThread() && message.channel.type === ChannelType.PrivateThread;
    const parent = message.channel.isThread() && !privateThread ? message.channel.parent : null;
    try {
      if (privateThread) {
        await message.author.send({
          content: `I can't answer in that private thread. ${content}`,
          flags: MessageFlags.SuppressEmbeds,
        });
      } else if (parent?.isTextBased() === true && !parent.isVoiceBased() && parent.isSendable()) {
        await parent.send({
          content: `I can't answer in <#${message.channelId}>. ${content}`,
          flags: MessageFlags.SuppressEmbeds,
        });
      } else {
        await message.reply({ content, flags: MessageFlags.SuppressEmbeds });
      }
    } catch (error) {
      this.#logger.warn("Could not deliver Discord thread permission guidance", {
        channelId: message.channelId,
        error: errorMessage(error),
      });
    }
  }

  /** A first message in a thread the bot did not start carries the thread's earlier messages. */
  private async threadContext(
    message: Message,
    botUserId: string,
    command: Readonly<{ name: string; args: string }> | undefined,
  ): Promise<MessageContext | undefined> {
    if (
      !message.channel.isThread() ||
      message.channel.ownerId === botUserId ||
      this.#engagedThreads.has(message.channelId) ||
      command !== undefined
    ) {
      return undefined;
    }
    try {
      const history = await message.channel.messages.fetch({ before: message.id, limit: 100 });
      this.rememberEngagedThread(message.channelId);
      const context = formatDiscordThreadContext(
        [...history.values()].sort((left, right) => left.createdTimestamp - right.createdTimestamp),
        message.id,
        botUserId,
      );
      return context === undefined
        ? undefined
        : { "discord.thread": `Earlier messages in this Discord thread:\n${context}` };
    } catch (error) {
      this.#logger.warn("Could not fetch Discord thread context", {
        channelId: message.channelId,
        error: errorMessage(error),
      });
      return undefined;
    }
  }

  private async dispatch(
    inbound: InboundMessage,
    userId: string,
    channelId: string,
  ): Promise<void> {
    const handler = this.#handler;
    if (handler === undefined) return;
    const command = inbound.command;
    this.#logger.info("Discord message received", {
      userId,
      userName: inbound.sender.displayName,
      conversation: inbound.address.key,
      ...(command === undefined ? {} : { command: command.name }),
      chars: inbound.text.length,
    });
    if (command?.name === "config" && this.#configUi !== undefined) {
      // The bridge never sees this command, so its admin gate cannot apply here.
      if (!inbound.isAdmin) {
        await inbound.responder.sendText(instanceAdminOnlyText);
        return;
      }
      if (!inbound.address.isPrivate) {
        await inbound.responder.sendText("Open Wirebot settings in a direct message with the bot.");
        return;
      }
      await this.#configUi.open(channelId);
      return;
    }
    try {
      await handler(inbound);
    } catch (error) {
      this.#logger.error("Discord message handler failed", error, { messageId: inbound.id });
      await inbound.responder
        .sendText(`Bridge error: ${errorMessage(error)}`)
        .catch(() => undefined);
    }
  }

  private async handleInteraction(interaction: Interaction): Promise<void> {
    if (this.wasRecentlyProcessed(`interaction:${interaction.id}`)) return;
    if (interaction.isChatInputCommand()) {
      await this.handleSlashCommand(interaction);
      return;
    }
    if (interaction.isButton()) {
      await this.handleButton(interaction);
      return;
    }
    if (interaction.isStringSelectMenu()) await this.handleSelect(interaction);
  }

  private async replyInteractionError(interaction: Interaction, error: unknown): Promise<void> {
    if (!interaction.isRepliable()) return;
    const content = `Bridge error: ${errorMessage(error)}`.slice(0, 2_000);
    if (interaction.isMessageComponent()) {
      await interaction.followUp({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined);
      return;
    }
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({ content, components: [] }).catch(() => undefined);
      return;
    }
    await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined);
  }

  private async handleSlashCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (interaction.commandName !== "wirebot") return;
    const channelId = interaction.channelId;
    const userId = interaction.user.id;
    if (channelId === null) return;
    if (!this.#allowedUserIds.has(userId)) {
      await interaction.reply({
        content: "You are not on this Wirebot instance's allow list.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const name = interaction.options.getSubcommand();
    const isPrivate = interaction.channel?.isDMBased() === true;
    const isThread = interaction.channel?.isThread() === true;
    if (!isPrivate && !isThread && isConversationCommand(name)) {
      await interaction.reply({
        content:
          "In servers each Discord thread is its own conversation. Run this command in a Wirebot thread or a direct message.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (name === "config" && this.#configUi !== undefined) {
      // The bridge never sees this command, so its admin gate cannot apply here.
      if (!this.isAdmin(userId)) {
        await interaction.reply({ content: instanceAdminOnlyText, flags: MessageFlags.Ephemeral });
        return;
      }
      if (!isPrivate) {
        await interaction.reply({
          content: "Open Wirebot settings in a direct message with the bot.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await this.#configUi.open(channelId);
      await interaction.editReply("Opened Wirebot settings below.");
      return;
    }

    await interaction.deferReply();
    const command = { name, args: "" };
    const initialReply: DiscordInitialReply = async (content, components) => {
      const sent = await interaction.editReply({
        content,
        flags: MessageFlags.SuppressEmbeds,
        ...(components === undefined ? {} : { components }),
      });
      return sent.id;
    };
    const responder = new DiscordResponder(
      this.#api,
      channelId,
      userId,
      this.requestChoice,
      this.#logger.child({
        userId,
        userName: interaction.user.globalName ?? interaction.user.username,
        conversation: `discord:${channelId}`,
      }),
      undefined,
      initialReply,
    );
    const inbound: InboundMessage = {
      id: `command:${interaction.id}`,
      address: {
        channel: this.name,
        key: `discord:${channelId}`,
        isPrivate,
        isGuest: false,
        deliveryTarget: discordDeliveryTarget(channelId),
        title: this.chatTitle(
          channelId,
          isPrivate,
          interaction.user.globalName ?? interaction.user.username,
        ),
      },
      sender: {
        id: userId,
        displayName: interaction.user.globalName ?? interaction.user.username,
      },
      text: `/wirebot ${name}`,
      command,
      attachments: [],
      isAdmin: this.isAdmin(userId),
      responder,
    };
    await this.dispatch(inbound, userId, channelId);
  }

  private async handleButton(interaction: ButtonInteraction): Promise<void> {
    await interaction.deferUpdate();
    if (interaction.customId.startsWith("wirebot_choice:")) {
      await this.handleChoice(interaction);
      return;
    }
    if (interaction.customId === `${discordConfigActionPrefix}:back`) {
      if (!(await this.requireConfigAdmin(interaction))) return;
      await this.#configUi?.showOverview(interaction.channelId, interaction.message.id);
      return;
    }
    const command = decodeCommandAction(interaction.customId);
    if (command !== undefined) await this.handleCommandButton(interaction, command);
  }

  private async handleSelect(interaction: StringSelectMenuInteraction): Promise<void> {
    if (!interaction.customId.startsWith(`${discordConfigActionPrefix}:`)) return;
    await interaction.deferUpdate();
    if (!(await this.requireConfigAdmin(interaction))) return;
    const selected = interaction.values[0];
    if (selected === undefined) return;
    if (interaction.customId === `${discordConfigActionPrefix}:field`) {
      await this.#configUi?.handleField(interaction.channelId, interaction.message.id, selected);
      return;
    }
    const field = interaction.customId.slice(`${discordConfigActionPrefix}:value:`.length);
    await this.#configUi?.handleValue(
      interaction.channelId,
      interaction.message.id,
      field,
      selected,
    );
  }

  private async handleChoice(interaction: ButtonInteraction): Promise<void> {
    const match = /^wirebot_choice:([0-9a-f]{16}):(\d+)$/u.exec(interaction.customId);
    const token = match?.[1];
    const index = Number(match?.[2]);
    const pending = token === undefined ? undefined : this.#pendingChoices.get(token);
    if (pending === undefined || pending.userId !== interaction.user.id) {
      await interaction
        .followUp({ content: "This choice has expired.", flags: MessageFlags.Ephemeral })
        .catch(() => undefined);
      return;
    }
    const selected = pending.options[index];
    if (selected === undefined) return;
    this.#pendingChoices.select(pending.token, selected.id);
    await this.#api
      .updateMessage({
        channelId: pending.context.channelId,
        messageId: pending.context.messageId,
        content: `${pending.context.baseText}\n\n→ ${selected.label}`.slice(0, 2_000),
        components: [],
      })
      .catch(() => undefined);
  }

  private async handleCommandButton(
    interaction: ButtonInteraction,
    command: Readonly<{ name: string; args: string }>,
  ): Promise<void> {
    const handler = this.#handler;
    const channelId = interaction.channelId;
    const userId = interaction.user.id;
    if (handler === undefined) return;
    if (!this.#allowedUserIds.has(userId)) {
      await interaction
        .followUp({
          content: "You are not on this Wirebot instance's allow list.",
          flags: MessageFlags.Ephemeral,
        })
        .catch(() => undefined);
      return;
    }
    await this.#api
      .updateMessage({
        channelId,
        messageId: interaction.message.id,
        content: interaction.message.content,
        components: [],
      })
      .catch(() => undefined);
    const isPrivate = interaction.channel?.isDMBased() === true;
    const displayName = interaction.user.globalName ?? interaction.user.username;
    const responder = this.responder(channelId, userId, interaction.message.id, displayName);
    const inbound: InboundMessage = {
      id: `action:${interaction.id}`,
      address: {
        channel: this.name,
        key: `discord:${channelId}`,
        isPrivate,
        isGuest: false,
        deliveryTarget: discordDeliveryTarget(channelId),
        title: this.chatTitle(channelId, isPrivate, displayName),
      },
      sender: { id: userId, displayName },
      text: `/${command.name}${command.args.length === 0 ? "" : ` ${command.args}`}`,
      command,
      attachments: [],
      isAdmin: this.isAdmin(userId),
      responder,
    };
    await this.dispatch(inbound, userId, channelId);
  }

  private async requireConfigAdmin(
    interaction: ButtonInteraction | StringSelectMenuInteraction,
  ): Promise<boolean> {
    const allowed =
      interaction.channel?.isDMBased() === true &&
      this.#allowedUserIds.has(interaction.user.id) &&
      this.isAdmin(interaction.user.id);
    if (!allowed) {
      await interaction
        .followUp({
          content: "Wirebot settings are available to its admins in direct messages.",
          flags: MessageFlags.Ephemeral,
        })
        .catch(() => undefined);
    }
    return allowed;
  }

  private readonly requestChoice = async (
    channelId: string,
    userId: string,
    prompt: string,
    options: readonly ChoiceOption[],
    signal?: AbortSignal,
  ): Promise<string | undefined> => {
    // Discord caps a message at 5 button rows of 5.
    const visibleOptions = options.slice(0, 25);
    return await this.#pendingChoices.request(userId, visibleOptions, signal, async (token) => {
      const baseText = choicePromptText(prompt, visibleOptions);
      const messageId = await this.#api.postMessage({
        channelId,
        content: baseText,
        components: choiceRows(token, visibleOptions),
      });
      return { channelId, messageId, baseText };
    });
  };

  private responder(
    channelId: string,
    userId: string,
    replyToMessageId: string | undefined,
    displayName: string,
  ): DiscordResponder {
    return new DiscordResponder(
      this.#api,
      channelId,
      userId,
      this.requestChoice,
      this.#logger.child({
        userId,
        userName: displayName,
        conversation: `discord:${channelId}`,
      }),
      replyToMessageId,
    );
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

  private rememberEngagedThread(threadId: string): void {
    this.#engagedThreads.delete(threadId);
    this.#engagedThreads.add(threadId);
    trimInsertionOrdered(this.#engagedThreads, engagedThreadLimit);
  }
}

function discordMessagingApi(client: Client): DiscordMessagingApi {
  const channel = async (channelId: string) => {
    const resolved = await client.channels.fetch(channelId);
    if (
      resolved === null ||
      !resolved.isTextBased() ||
      resolved.isVoiceBased() ||
      !resolved.isSendable()
    ) {
      throw new Error(`Discord channel ${channelId} is not text-sendable`);
    }
    return resolved;
  };
  // Mention suppression comes from the Client's allowedMentions default.
  return {
    postMessage: async (options) => {
      const target = await channel(options.channelId);
      const sent = await target.send({
        content: options.content,
        flags: MessageFlags.SuppressEmbeds,
        ...(options.components === undefined ? {} : { components: options.components }),
        ...(options.replyToMessageId === undefined
          ? {}
          : {
              reply: {
                messageReference: options.replyToMessageId,
                failIfNotExists: false,
              },
            }),
      });
      return sent.id;
    },
    updateMessage: async (options) => {
      const target = await channel(options.channelId);
      await target.messages.edit(options.messageId, {
        content: options.content,
        flags: MessageFlags.SuppressEmbeds,
        ...(options.components === undefined ? {} : { components: options.components }),
      });
    },
    deleteMessage: async (channelId, messageId) => {
      const target = await channel(channelId);
      await target.messages.delete(messageId);
    },
    sendTyping: async (channelId) => {
      const target = await channel(channelId);
      await target.sendTyping();
    },
  };
}
