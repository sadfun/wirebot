import { rm } from "node:fs/promises";
import { join } from "node:path";
import { SocketModeClient } from "@slack/socket-mode";
import { LogLevel, WebClient } from "@slack/web-api";
import type { SlackConfig } from "../../config/env.js";
import type {
  InboundAttachment,
  InboundMessage,
  ListedChannel,
  MessageContext,
  MessageHandler,
  MessagingChannel,
  OpenedChat,
  OutboundMessage,
  ProviderReference,
} from "../../core/channel.js";
import { commandName, instanceAdminOnlyText, isConversationCommand } from "../../core/commands.js";
import { trimInsertionOrdered, trimInsertionOrderedMap } from "../../shared/collections.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { PendingChoices } from "../choices.js";
import { decodeCommandAction } from "../command-actions.js";
import { reactToSlackMessage } from "../reactions.js";
import { isWorkspaceMember } from "./authorization.js";
import {
  chunkButtons,
  type SettingsAccess,
  SlackConfigUi,
  slackConfigActionPrefix,
} from "./config-ui.js";
import { downloadSlackFile, SlackFileDownloadError } from "./file.js";
import { escapeSlackEntities } from "./format.js";
import {
  describeSlackFile,
  formatThreadContext,
  normalizeSlackMessage,
  parseSlackCommand,
  routeSlackMessage,
  type SlackMessageEvent,
  type SlackThreadMessage,
  slackAttachmentKind,
} from "./message.js";
import { parseSlackDeliveryTarget, slackDeliveryTarget } from "./references.js";
import {
  choicePromptText,
  publishSlackMessage,
  type SlackBlock,
  type SlackChoiceRequester,
  type SlackMessagingApi,
  SlackResponder,
} from "./reply.js";

interface SocketEnvelope {
  readonly ack: (response?: unknown) => Promise<void>;
  readonly envelope_id?: string;
  readonly body?: unknown;
  readonly event?: unknown;
}

interface SlackSlashCommandPayload {
  readonly command?: string;
  readonly text?: string;
  readonly user_id?: string;
  readonly user_name?: string;
  readonly channel_id?: string;
  readonly channel_name?: string;
  readonly response_url?: string;
}

interface SlackBlockAction {
  readonly action_id?: string;
  readonly value?: string;
}

interface SlackInteractivePayload {
  readonly type?: string;
  readonly user?: { readonly id?: string };
  readonly channel?: { readonly id?: string };
  readonly message?: {
    readonly ts?: string;
    readonly thread_ts?: string;
    readonly text?: string;
  };
  readonly actions?: readonly SlackBlockAction[];
}

interface SlackChoiceContext {
  readonly channel: string;
  readonly messageTs: string;
  readonly baseText: string;
}

const recentEventLimit = 500;
const engagedThreadLimit = 500;
const displayNameCacheLimit = 500;
const membershipCacheLimit = 1_000;
/** Deactivations and role changes must take effect without a restart. */
const membershipCacheTtlMs = 10 * 60 * 1_000;
const webhookTimeoutMs = 10_000;

export class SlackChannel implements MessagingChannel {
  public readonly name = "slack";
  readonly #web: WebClient;
  readonly #socket: SocketModeClient;
  readonly #api: SlackMessagingApi;
  readonly #allowedUserIds: ReadonlySet<string>;
  readonly #allowAllWorkspaceMembers: boolean;
  readonly #adminUserIds: ReadonlySet<string> | undefined;
  readonly #configUi: SlackConfigUi | undefined;
  readonly #membership = new Map<string, Readonly<{ allowed: boolean; checkedAt: number }>>();
  #botTeamId: string | undefined;
  readonly #botToken: string;
  readonly #attachmentDirectory: string;
  readonly #logger: Logger;
  readonly #pendingChoices = new PendingChoices<SlackChoiceContext>(async (entry, status) => {
    await this.#api.updateMessage({
      channel: entry.context.channel,
      ts: entry.context.messageTs,
      text: `${entry.context.baseText}\n\n→ ${status}`,
      blocks: [],
    });
  });
  /** Threads the bot already answered in — first mentions there skip the history fetch. */
  readonly #engagedThreads = new Set<string>();
  /**
   * Conversation key → Slack ts of the `new` command that restarted it. The
   * next ordinary message there carries the messages before that ts as
   * context, so the fresh session knows the discussion without the old
   * task's memory.
   */
  readonly #restartedConversations = new Map<string, string>();
  readonly #recentEvents = new Set<string>();
  readonly #displayNames = new Map<string, string>();
  /** Channel → `#name`; undefined when the app may not read channels (no `channels:read`). */
  readonly #channelNames = new Map<string, string | undefined>();
  #handler: MessageHandler | undefined;
  #botUserId: string | undefined;

  public constructor(
    config: SlackConfig,
    attachmentDirectory: string,
    logger: Logger,
    configAccess?: SettingsAccess,
  ) {
    this.#botToken = config.botToken;
    this.#allowedUserIds = config.allowedUserIds;
    this.#allowAllWorkspaceMembers = config.allowAllWorkspaceMembers;
    this.#adminUserIds = config.adminUserIds;
    this.#attachmentDirectory = attachmentDirectory;
    this.#logger = logger;
    this.#web = new WebClient(config.botToken, { logLevel: LogLevel.ERROR });
    this.#socket = new SocketModeClient({ appToken: config.appToken, logLevel: LogLevel.ERROR });
    this.#api = webMessagingApi(this.#web);
    this.#configUi =
      configAccess === undefined
        ? undefined
        : new SlackConfigUi(this.#api, configAccess, logger.child({ component: "slack-config" }));
    this.#socket.on("message", (envelope: SocketEnvelope) => {
      void this.withAck(envelope, async () => {
        await this.handleMessageEvent(envelope.event as SlackMessageEvent);
      });
    });
    this.#socket.on("slash_commands", (envelope: SocketEnvelope) => {
      void this.withAck(envelope, async () => {
        await this.handleSlashCommand(envelope.body as SlackSlashCommandPayload);
      });
    });
    this.#socket.on("interactive", (envelope: SocketEnvelope) => {
      void this.withAck(envelope, async () => {
        await this.handleInteractive(envelope.body as SlackInteractivePayload);
      });
    });
  }

  public async start(handler: MessageHandler): Promise<void> {
    this.#handler = handler;
    const auth = await this.#web.auth.test();
    if (auth.user_id === undefined) {
      throw new Error("Slack auth.test did not identify the bot user");
    }
    this.#botUserId = auth.user_id;
    this.#botTeamId = auth.team_id;
    if (this.#allowAllWorkspaceMembers && this.#botTeamId === undefined) {
      throw new Error("Slack auth.test did not identify the workspace for member authorization");
    }
    await this.#socket.start();
    this.#logger.info("Slack bot connected through Socket Mode", {
      botUserId: auth.user_id,
      team: auth.team ?? "unknown",
      authorization: this.#allowAllWorkspaceMembers ? "workspace-members" : "allowlist",
    });
  }

  public isAuthorized(principal: ProviderReference): boolean | Promise<boolean> {
    if (principal.provider !== this.name || principal.resource !== "user") return false;
    return this.isUserAllowed(principal.id);
  }

  public async isAuthorizedAdmin(principal: ProviderReference): Promise<boolean> {
    return (await this.isAuthorized(principal)) && this.isAdmin(principal.id);
  }

  private isUserAllowed(userId: string): boolean | Promise<boolean> {
    if (!this.#allowAllWorkspaceMembers) return this.#allowedUserIds.has(userId);
    const cached = this.#membership.get(userId);
    if (cached !== undefined && Date.now() - cached.checkedAt < membershipCacheTtlMs) {
      return cached.allowed;
    }
    return this.checkWorkspaceMembership(userId);
  }

  private isAdmin(userId: string): boolean {
    return this.#adminUserIds === undefined || this.#adminUserIds.has(userId);
  }

  private async dispatch(
    inbound: InboundMessage,
    channelId: string,
    userId: string,
  ): Promise<void> {
    const handler = this.#handler;
    if (handler === undefined) return;
    const command = inbound.command;
    this.#logger.info("Slack message received", {
      userId,
      userName: inbound.sender.displayName,
      conversation: inbound.address.key,
      ...(command === undefined ? {} : { command: command.name }),
      chars: inbound.text.length,
      attachments: inbound.attachments.length,
    });
    if (command?.name === "new") this.rememberRestart(inbound.address.key, inbound.id);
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
    await handler(inbound);
  }

  private async checkWorkspaceMembership(userId: string): Promise<boolean> {
    const botTeamId = this.#botTeamId;
    if (botTeamId === undefined) return false;
    let allowed = false;
    try {
      const response = await this.#web.users.info({ user: userId });
      allowed = isWorkspaceMember(response.user, botTeamId);
      const profile = response.user?.profile;
      const name = firstNonEmpty(profile?.display_name, profile?.real_name, response.user?.name);
      if (name !== undefined) {
        if (this.#displayNames.size >= displayNameCacheLimit) this.#displayNames.clear();
        this.#displayNames.set(userId, name);
      }
    } catch (error) {
      // Fail closed: an unknown user (e.g. a Slack Connect outsider the bot
      // token cannot see) is not a workspace member.
      this.#logger.debug("Slack membership lookup failed", {
        userId,
        error: errorMessage(error),
      });
      return false;
    }
    this.#membership.delete(userId);
    this.#membership.set(userId, { allowed, checkedAt: Date.now() });
    while (this.#membership.size > membershipCacheLimit) {
      const oldest = this.#membership.keys().next().value;
      if (oldest === undefined) break;
      this.#membership.delete(oldest);
    }
    return allowed;
  }

  public async stop(): Promise<void> {
    await this.#socket.disconnect().catch((error: unknown) => {
      this.#logger.debug("Slack socket disconnect failed", { error: errorMessage(error) });
    });
    await this.#pendingChoices.declineAll("Request cancelled");
  }

  public async publish(
    targetReference: ProviderReference,
    message: OutboundMessage,
  ): Promise<void> {
    const target = parseSlackDeliveryTarget(targetReference);
    await publishSlackMessage(this.#api, target, message, this.#logger);
  }

  /**
   * A new thread in the channel, under a message that names it. A direct chat
   * with the app is one conversation, with no threads of its own.
   */
  public async openChat(
    beside: ProviderReference,
    owner: ProviderReference,
    title: string,
  ): Promise<OpenedChat | undefined> {
    const { channel, channelType } = parseSlackDeliveryTarget(beside);
    if (channelType === "im" || !(await this.isAuthorized(owner))) return undefined;
    const root = await this.#api.postMessage({ channel, text: escapeSlackEntities(title) });
    const thread = `${channel}:${root}`;
    this.rememberEngagedThread(thread);
    return {
      key: `slack:${thread}`,
      title,
      target: slackDeliveryTarget(channel, channelType, root),
      responder: new SlackResponder(
        this.#api,
        channel,
        root,
        owner.id,
        this.requestChoice,
        this.#logger.child({ userId: owner.id, conversation: `slack:${thread}` }),
      ),
    };
  }

  private async withAck(envelope: SocketEnvelope, work: () => Promise<void>): Promise<void> {
    // Slack retries unacknowledged envelopes after a few seconds, so always
    // acknowledge first and process afterwards.
    try {
      await envelope.ack();
    } catch (error) {
      this.#logger.debug("Slack envelope acknowledgement failed", {
        error: errorMessage(error),
      });
    }
    // A dropped connection can redeliver an envelope whose ack was lost;
    // slash commands and button clicks must not execute twice.
    const envelopeId = envelope.envelope_id;
    if (envelopeId !== undefined && this.wasRecentlyProcessed(`envelope:${envelopeId}`)) return;
    try {
      await work();
    } catch (error) {
      this.#logger.error("Slack event handling failed", error);
    }
  }

  private async handleMessageEvent(event: SlackMessageEvent): Promise<void> {
    const handler = this.#handler;
    const botUserId = this.#botUserId;
    if (handler === undefined || botUserId === undefined) return;
    if (typeof event.channel !== "string" || typeof event.ts !== "string") return;
    if (this.wasRecentlyProcessed(`message:${event.channel}:${event.ts}`)) return;

    const route = routeSlackMessage(event, botUserId);
    const sender = event.user;
    if (route === undefined || sender === undefined) return;
    if (!(await this.isUserAllowed(sender))) {
      this.#logger.warn("Ignored Slack message from unauthorized user", { userId: sender });
      return;
    }

    const normalized = normalizeSlackMessage(event, botUserId);
    const directory = join(this.#attachmentDirectory, crypto.randomUUID());
    const attachments: InboundAttachment[] = [];
    const failures: string[] = [];
    for (const [index, file] of normalized.files.entries()) {
      const description = describeSlackFile(file);
      try {
        const path = await downloadSlackFile(file, {
          botToken: this.#botToken,
          directory,
          index,
        });
        attachments.push({ kind: slackAttachmentKind(file), path, description });
      } catch (error) {
        this.#logger.warn("Could not download Slack attachment", {
          messageTs: event.ts,
          description,
          error: errorMessage(error).replaceAll(this.#botToken, "<redacted>"),
        });
        const reason =
          error instanceof SlackFileDownloadError
            ? error.userMessage
            : "Slack could not provide the file";
        failures.push(`[${description} was not attached: ${reason}.]`);
      }
    }

    const caption = [normalized.text, ...failures].filter((part) => part.length > 0).join("\n\n");
    // A bare file upload has no text; describe the attachments so the message
    // still reaches the agent instead of being dropped after the download.
    const text =
      caption.length > 0
        ? caption
        : attachments.map((attachment) => `[Attached: ${attachment.description}]`).join("\n");
    if (text.length === 0) {
      if (normalized.files.length > 0) {
        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      }
      return;
    }
    // Mentions such as "@Wirebot /new" arrive as plain text; a message with files is never a command.
    const command = attachments.length === 0 ? parseSlackCommand(text) : undefined;
    const context =
      command === undefined
        ? await this.threadContext(event, botUserId, `${event.channel}:${route.conversationSuffix}`)
        : undefined;
    const senderName = await this.displayName(sender);
    const responder = new SlackResponder(
      this.#api,
      event.channel,
      route.replyThreadTs,
      sender,
      this.requestChoice,
      this.#logger.child({
        userId: sender,
        userName: senderName,
        conversation: `slack:${event.channel}:${route.conversationSuffix}`,
      }),
    );
    const inbound: InboundMessage = {
      id: event.ts,
      address: {
        channel: this.name,
        key: `slack:${event.channel}:${route.conversationSuffix}`,
        isPrivate: event.channel_type === "im",
        isGuest: false,
        deliveryTarget: slackDeliveryTarget(event.channel, event.channel_type, route.replyThreadTs),
        title: await this.chatTitle(event.channel, event.channel_type === "im", senderName),
      },
      react: (reaction) => reactToSlackMessage(this.#web, event.channel, event.ts, reaction),
      sender: {
        id: sender,
        displayName: senderName,
      },
      text,
      ...(command === undefined ? {} : { command }),
      ...(context === undefined ? {} : { context }),
      attachments,
      isAdmin: this.isAdmin(sender),
      responder,
    };
    try {
      await this.dispatch(inbound, event.channel, sender);
    } catch (error) {
      this.#logger.error("Slack message handler failed", error, { messageTs: inbound.id });
      await responder.sendText(`Bridge error: ${errorMessage(error)}`).catch(() => undefined);
    }
  }

  /**
   * A first mention inside an existing thread calls the bot into a running
   * discussion; fetch the earlier messages so the agent sees what it is about.
   * A command gets none, and leaves the thread as it was: an agent reads a
   * command only from a message that is the command alone.
   */
  private async threadContext(
    event: SlackMessageEvent,
    botUserId: string,
    threadKey: string,
  ): Promise<MessageContext | undefined> {
    const engaged = this.#engagedThreads.has(threadKey);
    if (event.channel_type !== "im") this.rememberEngagedThread(threadKey);
    const conversationKey = `slack:${threadKey}`;
    const restartTs = this.#restartedConversations.get(conversationKey);
    if (restartTs !== undefined) {
      this.#restartedConversations.delete(conversationKey);
      return await this.restartContext(event, botUserId, restartTs);
    }
    if (
      event.channel_type === "im" ||
      engaged ||
      event.thread_ts === undefined ||
      event.thread_ts === event.ts ||
      event.text?.includes(`<@${botUserId}>`) !== true
    ) {
      return undefined;
    }
    try {
      const replies = await this.#api.fetchThreadReplies(event.channel, event.thread_ts, 100);
      const context = formatThreadContext(
        replies,
        event.ts,
        await this.nameResolver(replies, botUserId),
      );
      if (context === undefined) return undefined;
      return { "slack.thread": `Earlier messages in this Slack thread:\n${context}` };
    } catch (error) {
      this.#logger.warn("Could not fetch Slack thread context", {
        threadTs: event.thread_ts,
        error: errorMessage(error),
      });
      return undefined;
    }
  }

  /**
   * First ordinary message after `new`: replay the conversation as it stood
   * before the restart — the thread's replies, or the DM's recent messages —
   * so the fresh session starts informed but without the old session's memory.
   */
  private async restartContext(
    event: SlackMessageEvent,
    botUserId: string,
    restartTs: string,
  ): Promise<MessageContext | undefined> {
    const isDirect = event.channel_type === "im";
    try {
      const messages = isDirect
        ? await this.#api.fetchHistory(event.channel, restartTs, 100)
        : await this.#api.fetchThreadReplies(event.channel, event.thread_ts ?? event.ts, 100);
      const context = formatThreadContext(
        messages,
        event.ts,
        await this.nameResolver(messages, botUserId),
        undefined,
        restartTs,
      );
      if (context === undefined) return undefined;
      const scope = isDirect ? "conversation" : "thread";
      return {
        "slack.before-restart": `Messages in this Slack ${scope} before the session restart, for reference only; the previous session's memory is gone:\n${context}`,
      };
    } catch (error) {
      this.#logger.warn("Could not fetch Slack context after a restart", {
        channel: event.channel,
        threadTs: event.thread_ts,
        error: errorMessage(error),
      });
      return undefined;
    }
  }

  private async nameResolver(
    messages: readonly SlackThreadMessage[],
    botUserId: string,
  ): Promise<(message: SlackThreadMessage) => string> {
    const uniqueUsers = [
      ...new Set(
        messages
          .map((message) => message.user)
          .filter((user): user is string => user !== undefined),
      ),
    ];
    const names = new Map<string, string>();
    for (const user of uniqueUsers) {
      names.set(user, user === botUserId ? "Wirebot (this bot)" : await this.displayName(user));
    }
    return (message) =>
      message.user !== undefined
        ? (names.get(message.user) ?? message.user)
        : message.bot_id !== undefined
          ? "bot"
          : "unknown";
  }

  private rememberRestart(conversationKey: string, messageId: string): void {
    // Slash commands carry no message ts; "now" still excludes the restart itself.
    const ts = /^\d+\.\d+$/u.test(messageId) ? messageId : (Date.now() / 1_000).toFixed(6);
    this.#restartedConversations.delete(conversationKey);
    this.#restartedConversations.set(conversationKey, ts);
    trimInsertionOrderedMap(this.#restartedConversations, engagedThreadLimit);
  }

  private async handleSlashCommand(payload: SlackSlashCommandPayload): Promise<void> {
    const handler = this.#handler;
    const userId = payload.user_id;
    const channelId = payload.channel_id;
    if (handler === undefined || userId === undefined || channelId === undefined) return;
    const respondEphemerally = async (text: string): Promise<void> => {
      await this.#api.postEphemeral({ channel: channelId, user: userId, text }).catch(async () => {
        await this.respondThroughWebhook(payload.response_url, text);
      });
    };
    if (!(await this.isUserAllowed(userId))) {
      this.#logger.warn("Ignored Slack slash command from unauthorized user", { userId });
      await this.respondThroughWebhook(
        payload.response_url,
        "You are not on this Wirebot instance's allow list.",
      );
      return;
    }

    // The command's name, and its arguments as written; anything else asks for help.
    const [, word = "", args = ""] = /^(\S*)\s*([\s\S]*)$/u.exec((payload.text ?? "").trim()) ?? [];
    const name = new RegExp(`^${commandName}$`, "u").test(word.toLowerCase())
      ? word.toLowerCase()
      : "help";
    // Conversation IDs starting with D are direct messages; channel_name is
    // spoofable (a channel can literally be named "directmessage").
    const isDirect = channelId.startsWith("D");
    if (!isDirect && isConversationCommand(name)) {
      // In channels every thread is its own conversation, and a slash command
      // carries no thread information, so these commands cannot pick a target.
      await respondEphemerally(
        `In channels each thread is its own conversation, so \`/wirebot ${name}\` cannot tell which one you mean. Mention the bot inside the thread instead (\`@Wirebot /${name}\`), or run it in a direct message with the bot.`,
      );
      return;
    }
    const command = { name, args: name === "help" ? "" : args };
    const commandSenderName = payload.user_name ?? (await this.displayName(userId));
    const responder = new SlackResponder(
      this.#api,
      channelId,
      undefined,
      userId,
      this.requestChoice,
      this.#logger.child({
        userId,
        userName: commandSenderName,
        conversation: `slack:${channelId}:main`,
      }),
      payload.response_url,
    );
    const inbound: InboundMessage = {
      id: `slash:${crypto.randomUUID()}`,
      address: {
        channel: this.name,
        key: `slack:${channelId}:main`,
        isPrivate: isDirect,
        isGuest: false,
        ...(isDirect
          ? { deliveryTarget: slackDeliveryTarget(channelId, "im"), title: commandSenderName }
          : {}),
      },
      sender: {
        id: userId,
        displayName: commandSenderName,
      },
      text: `/${command.name}${command.args.length === 0 ? "" : ` ${command.args}`}`,
      command,
      attachments: [],
      isAdmin: this.isAdmin(userId),
      responder,
    };
    try {
      await this.dispatch(inbound, channelId, userId);
    } catch (error) {
      this.#logger.error("Slack slash command failed", error, { command: command.name });
      await respondEphemerally(`Bridge error: ${errorMessage(error)}`).catch(() => undefined);
    }
  }

  private async handleInteractive(payload: SlackInteractivePayload): Promise<void> {
    if (payload.type !== "block_actions") return;
    const action = payload.actions?.[0];
    const userId = payload.user?.id;
    const channelId = payload.channel?.id;
    const actionId = action?.action_id;
    if (action === undefined || actionId === undefined || userId === undefined) return;
    if (actionId === "wirebot_link") return;
    if (!(await this.isUserAllowed(userId))) {
      this.#logger.warn("Ignored Slack interaction from unauthorized user", { userId });
      return;
    }
    if (actionId.startsWith(slackConfigActionPrefix)) {
      const messageTs = payload.message?.ts;
      if (this.#configUi === undefined || channelId === undefined || messageTs === undefined) {
        return;
      }
      if (!this.isAdmin(userId)) {
        await this.#api
          .postEphemeral({
            channel: channelId,
            user: userId,
            text: "Wirebot settings are limited to its admins.",
          })
          .catch(() => undefined);
        return;
      }
      await this.#configUi.handleAction(action.value ?? "", channelId, messageTs);
      return;
    }
    if (actionId.startsWith("wirebot_choice")) {
      await this.handleChoiceAction(action, userId, channelId);
      return;
    }
    if (actionId.startsWith("wirebot_cmd")) {
      await this.handleCommandAction(action, payload, userId, channelId);
    }
  }

  private async handleChoiceAction(
    action: SlackBlockAction,
    userId: string,
    channelId: string | undefined,
  ): Promise<void> {
    const match = /^([0-9a-f]{16}):(\d+)$/u.exec(action.value ?? "");
    const token = match?.[1];
    const index = Number(match?.[2]);
    if (token === undefined) return;
    const pending = this.#pendingChoices.get(token);
    if (pending === undefined || pending.userId !== userId) {
      if (channelId !== undefined) {
        await this.#api
          .postEphemeral({ channel: channelId, user: userId, text: "This choice has expired." })
          .catch(() => undefined);
      }
      return;
    }
    const selected = pending.options[index];
    if (selected === undefined) return;
    this.#pendingChoices.select(token, selected.id);
    await this.#api
      .updateMessage({
        channel: pending.context.channel,
        ts: pending.context.messageTs,
        text: `${pending.context.baseText}\n\n→ ${escapeSlackEntities(selected.label)}`,
        blocks: [],
      })
      .catch(() => undefined);
  }

  private async handleCommandAction(
    action: SlackBlockAction,
    payload: SlackInteractivePayload,
    userId: string,
    channelId: string | undefined,
  ): Promise<void> {
    const handler = this.#handler;
    const command = decodeCommandAction(action.value ?? "");
    const messageTs = payload.message?.ts;
    if (handler === undefined || command === undefined || channelId === undefined) return;
    if (messageTs === undefined) return;
    // Conversation IDs starting with D are direct messages with the app.
    const isDirect = channelId.startsWith("D");
    const threadRoot = payload.message?.thread_ts ?? messageTs;
    const conversationSuffix = isDirect ? "main" : threadRoot;
    const replyThreadTs = isDirect ? undefined : threadRoot;
    const actorName = await this.displayName(userId);
    const responder = new SlackResponder(
      this.#api,
      channelId,
      replyThreadTs,
      userId,
      this.requestChoice,
      this.#logger.child({
        userId,
        userName: actorName,
        conversation: `slack:${channelId}:${conversationSuffix}`,
      }),
    );
    const inbound: InboundMessage = {
      id: `action:${crypto.randomUUID()}`,
      address: {
        channel: this.name,
        key: `slack:${channelId}:${conversationSuffix}`,
        isPrivate: isDirect,
        isGuest: false,
        deliveryTarget: slackDeliveryTarget(channelId, isDirect ? "im" : "channel", replyThreadTs),
        title: await this.chatTitle(channelId, isDirect, actorName),
      },
      sender: {
        id: userId,
        displayName: actorName,
      },
      text: `/${command.name}${command.args.length === 0 ? "" : ` ${command.args}`}`,
      command,
      attachments: [],
      isAdmin: this.isAdmin(userId),
      responder,
    };
    try {
      await this.dispatch(inbound, channelId, userId);
    } catch (error) {
      this.#logger.error("Slack command action failed", error, { command: command.name });
      await responder.sendText(`Bridge error: ${errorMessage(error)}`).catch(() => undefined);
    }
  }

  private readonly requestChoice: SlackChoiceRequester = async (
    channel,
    threadTs,
    userId,
    prompt,
    options,
    signal,
  ): Promise<string | undefined> => {
    return await this.#pendingChoices.request(userId, options, signal, async (token) => {
      const baseText = choicePromptText(prompt, options);
      const blocks: readonly SlackBlock[] = [
        { type: "section", text: { type: "mrkdwn", text: baseText } },
        ...chunkButtons(
          options.map((option, index) => ({
            type: "button" as const,
            text: { type: "plain_text" as const, text: option.label.slice(0, 75) },
            action_id: `wirebot_choice_${index}`,
            value: `${token}:${index}`,
          })),
        ),
      ];
      const messageTs = await this.#api.postMessage({
        channel,
        text: baseText,
        blocks,
        ...(threadTs === undefined ? {} : { threadTs }),
      });
      return { channel, messageTs, baseText };
    });
  };

  /** The channels the bot is in, which Slack lists for an app with `channels:read` and `groups:read`. */
  public async channels(): Promise<readonly ListedChannel[]> {
    const listed: ListedChannel[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.#web.users.conversations({
        types: "public_channel,private_channel",
        exclude_archived: true,
        limit: 200,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const channel of page.channels ?? []) {
        if (channel.id === undefined || channel.name === undefined) continue;
        listed.push({
          key: `slack:${channel.id}`,
          title: `#${channel.name}`,
          target: slackDeliveryTarget(
            channel.id,
            channel.is_private === true ? "group" : "channel",
          ),
        });
      }
      cursor = page.response_metadata?.next_cursor || undefined;
    } while (cursor !== undefined);
    return listed;
  }

  /** What people call a chat: the person for a direct chat, the channel's thread otherwise. */
  private async chatTitle(
    channelId: string,
    direct: boolean,
    personName: string,
  ): Promise<string | undefined> {
    if (direct) return personName;
    const channel = await this.channelName(channelId);
    return channel === undefined ? undefined : `${channel} › thread`;
  }

  private async channelName(channelId: string): Promise<string | undefined> {
    if (this.#channelNames.has(channelId)) return this.#channelNames.get(channelId);
    try {
      const response = await this.#web.conversations.info({ channel: channelId });
      const name = response.channel?.name;
      return this.rememberChannelName(channelId, name === undefined ? undefined : `#${name}`);
    } catch (error) {
      // Without the scope it stays nameless; any other failure is tried again next time.
      this.#logger.debug("Slack channel lookup failed", { channelId, error: errorMessage(error) });
      if (slackErrorCode(error) === "missing_scope") this.rememberChannelName(channelId, undefined);
      return undefined;
    }
  }

  private rememberChannelName(channelId: string, name: string | undefined): string | undefined {
    if (this.#channelNames.size >= displayNameCacheLimit) this.#channelNames.clear();
    this.#channelNames.set(channelId, name);
    return name;
  }

  private async displayName(userId: string): Promise<string> {
    const cached = this.#displayNames.get(userId);
    if (cached !== undefined) return cached;
    try {
      const response = await this.#web.users.info({ user: userId });
      const profile = response.user?.profile;
      const name =
        firstNonEmpty(profile?.display_name, profile?.real_name, response.user?.name) ?? userId;
      if (this.#displayNames.size >= displayNameCacheLimit) this.#displayNames.clear();
      this.#displayNames.set(userId, name);
      return name;
    } catch (error) {
      // A transient lookup failure must not pin the raw ID until a restart.
      this.#logger.debug("Slack user lookup failed", { userId, error: errorMessage(error) });
      return userId;
    }
  }

  private async respondThroughWebhook(url: string | undefined, text: string): Promise<void> {
    if (url === undefined) return;
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ response_type: "ephemeral", text }),
      signal: AbortSignal.timeout(webhookTimeoutMs),
    }).catch((error: unknown) => {
      this.#logger.debug("Slack response webhook failed", { error: errorMessage(error) });
    });
  }

  private wasRecentlyProcessed(key: string): boolean {
    if (this.#recentEvents.has(key)) return true;
    this.#recentEvents.add(key);
    trimInsertionOrdered(this.#recentEvents, recentEventLimit);
    return false;
  }

  private rememberEngagedThread(key: string): void {
    this.#engagedThreads.delete(key);
    this.#engagedThreads.add(key);
    trimInsertionOrdered(this.#engagedThreads, engagedThreadLimit);
  }
}

function webMessagingApi(web: WebClient): SlackMessagingApi {
  return {
    async postMessage(options) {
      const result = await web.chat.postMessage({
        channel: options.channel,
        text: options.text,
        unfurl_links: false,
        unfurl_media: false,
        ...(options.threadTs === undefined ? {} : { thread_ts: options.threadTs }),
        ...(options.blocks === undefined ? {} : { blocks: [...options.blocks] }),
      });
      if (result.ts === undefined) {
        throw new Error("Slack did not return a timestamp for the posted message");
      }
      return result.ts;
    },
    async updateMessage(options) {
      await web.chat.update({
        channel: options.channel,
        ts: options.ts,
        text: options.text,
        blocks: options.blocks === undefined ? [] : [...options.blocks],
      });
    },
    async deleteMessage(channel, ts) {
      await web.chat.delete({ channel, ts });
    },
    async uploadFile(options) {
      const contents = { file: options.path, filename: options.filename };
      if (options.threadTs === undefined) {
        await web.filesUploadV2({ ...contents, channel_id: options.channel });
      } else {
        await web.filesUploadV2({
          ...contents,
          channel_id: options.channel,
          thread_ts: options.threadTs,
        });
      }
    },
    async postEphemeral(options) {
      await web.chat.postEphemeral({
        channel: options.channel,
        user: options.user,
        text: options.text,
      });
    },
    async fetchThreadReplies(channel, threadTs, limit) {
      const messages: SlackThreadMessage[] = [];
      let cursor: string | undefined;
      do {
        const result = await web.conversations.replies({
          channel,
          ts: threadTs,
          limit: 200,
          ...(cursor === undefined ? {} : { cursor }),
        });
        messages.push(...((result.messages ?? []) as unknown as readonly SlackThreadMessage[]));
        const next = result.response_metadata?.next_cursor?.trim();
        cursor = next === undefined || next.length === 0 ? undefined : next;
      } while (cursor !== undefined);
      return messages.slice(-limit);
    },
    async fetchHistory(channel, latestTs, limit) {
      const result = await web.conversations.history({
        channel,
        latest: latestTs,
        inclusive: false,
        limit,
      });
      // Slack returns newest first.
      return [...((result.messages ?? []) as unknown as readonly SlackThreadMessage[])].reverse();
    },
  };
}

function firstNonEmpty(...values: readonly (string | undefined)[]): string | undefined {
  for (const value of values) {
    if (value !== undefined && value.trim().length > 0) return value;
  }
  return undefined;
}

/** The error Slack's Web API answered with, such as `missing_scope`. */
function slackErrorCode(error: unknown): string | undefined {
  const data = (error as { readonly data?: { readonly error?: unknown } } | undefined)?.data;
  return typeof data?.error === "string" ? data.error : undefined;
}
