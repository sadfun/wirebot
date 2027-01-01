/**
 * The Slack connector: its connection to Slack over Socket Mode, what each
 * event becomes, and the chats it answers in.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { SocketModeClient } from "@slack/socket-mode";
import { LogLevel, type WebClient } from "@slack/web-api";
import type { SlackConfig } from "../../config/env.js";
import type { Admission } from "../../core/access.js";
import type {
  InboundCommand,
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
import { commandText } from "../../core/command-text.js";
import { ownerOnlyText } from "../../core/commands.js";
import { trimInsertionOrderedMap } from "../../shared/collections.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { ArrivalQueue } from "../arrivals.js";
import { decodeCommandAction } from "../command-actions.js";
import { untilAnswered } from "../connect.js";
import type { Decide, Journal } from "../journal.js";
import { idList } from "../native-ids.js";
import {
  isRefusal,
  type SlackApi,
  type SlackPlace,
  slackListClient,
  slackWebClient,
  webSlackApi,
} from "./api.js";
import { SlackAuthorization } from "./authorization.js";
import { mentionedCommandRefusal, parseSlashCommand, slashCommandRefusal } from "./commands.js";
import { type SettingsAccess, SlackConfigUi, slackConfigActionPrefix } from "./config-ui.js";
import { SlackDirectory } from "./directory.js";
import { rememberedEvents, SlackEnvelopes, type SlackSlashCommandPayload } from "./envelopes.js";
import { escapeSlackEntities } from "./format.js";
import { conversationKey, SlackInbound, slackPlaceOf } from "./inbound.js";
import { commandActionPrefix, type SlackPress } from "./interaction.js";
import {
  type BotIdentity,
  conversationOf,
  isDirectChat,
  isForBot,
  type SlackEvent,
  type SlackMessageEvent,
} from "./message.js";
import { publishSlackMessage } from "./post.js";
import { isQuestionAction } from "./question-blocks.js";
import { SlackQuestions } from "./questions.js";
import { parseSlackDeliveryTarget, slackDeliveryTarget } from "./references.js";
import {
  type ResponderOptions,
  SlackCommandResponder,
  SlackPressResponder,
  SlackResponder,
} from "./reply.js";

/**
 * A mention in a channel the bot is in comes as two events. The one named
 * `message` says more, so the other waits this long for it.
 */
const mentionGraceMs = 2_000;

const staleMenuText = `This menu is no longer open. Send \`${commandText({ channel: "slack", isPrivate: true }, "config")}\` again.`;

export class SlackChannel implements MessagingChannel {
  public readonly name = "slack";
  public readonly directory: SlackDirectory;
  readonly #web: WebClient;
  readonly #socket: SocketModeClient;
  readonly #api: SlackApi;
  readonly #admission: Admission;
  readonly #authorization: SlackAuthorization;
  readonly #questions: SlackQuestions;
  readonly #inbound: SlackInbound;
  readonly #configUi: SlackConfigUi | undefined;
  readonly #journal: Journal;
  readonly #logger: Logger;
  readonly #arrivals = new ArrivalQueue(async (message) => await this.deliver(message));
  /**
   * Whether each recent message was Wirebot's, by channel and ts: its twin is
   * given the same. A twin can come as late as Slack repeats an event.
   */
  readonly #verdicts = new Map<string, Promise<boolean>>();
  #inbox: Inbox | undefined;
  #bot: BotIdentity | undefined;

  public constructor(
    config: SlackConfig,
    admission: Admission,
    attachmentDirectory: string,
    journal: Journal,
    logger: Logger,
    configAccess?: SettingsAccess,
  ) {
    this.#journal = journal;
    this.#logger = logger;
    this.#web = slackWebClient(config.botToken);
    this.#api = webSlackApi(this.#web);
    this.#admission = admission;
    this.directory = new SlackDirectory(this.#web, slackListClient(config.botToken), logger);
    this.#authorization = new SlackAuthorization(admission, this.directory, logger);
    this.#questions = new SlackQuestions(this.#api, logger);
    this.#inbound = new SlackInbound({
      api: this.#api,
      web: this.#web,
      directory: this.directory,
      botToken: config.botToken,
      attachmentDirectory,
      logger,
    });
    this.#configUi =
      configAccess === undefined
        ? undefined
        : new SlackConfigUi(this.#api, configAccess, logger.child({ component: "slack-config" }));
    this.#socket = new SocketModeClient({ appToken: config.appToken, logLevel: LogLevel.ERROR });
    const envelopes = new SlackEnvelopes(
      journal,
      {
        bot: () => this.#bot,
        event: async (event, bot, decide) => await this.handleEvent(event, bot, decide),
        slashCommand: async (payload) => await this.handleSlashCommand(payload),
        press: async (press) => await this.handlePress(press),
      },
      logger,
    );
    envelopes.listen(this.#socket);
  }

  public async start(inbox: Inbox, ending: AbortSignal): Promise<void> {
    this.#inbox = inbox;
    const auth = await untilAnswered(
      async () => await this.#web.auth.test(),
      isRefusal,
      ending,
      this.#logger,
    );
    if (auth.user_id === undefined || auth.team_id === undefined) {
      throw new Error("Slack auth.test did not identify the bot and its workspace");
    }
    this.directory.signedInTo({ id: auth.team_id, name: auth.team ?? auth.team_id });
    this.#bot = { userId: auth.user_id, botId: auth.bot_id };
    await untilAnswered(async () => await this.#socket.start(), isRefusal, ending, this.#logger);
    this.#logger.info("Slack bot connected through Socket Mode", {
      botUserId: auth.user_id,
      team: auth.team ?? "unknown",
    });
  }

  public async stop(): Promise<void> {
    await this.#socket.disconnect().catch((error: unknown) => {
      this.#logger.debug("Slack socket disconnect failed", { error: errorMessage(error) });
    });
    await this.#questions.closeAll();
    await this.#journal.settled();
  }

  public async admits(person: ProviderReference, target: ProviderReference): Promise<boolean> {
    if (person.provider !== this.name || person.resource !== "user") return false;
    if (target.provider !== this.name || target.resource !== "destination") return false;
    return await this.#authorization.admits(person.id, parseSlackDeliveryTarget(target).channel);
  }

  public async publish(
    target: ProviderReference,
    message: OutboundMessage,
  ): Promise<readonly LostFile[]> {
    const place = parseSlackDeliveryTarget(target);
    return await publishSlackMessage(this.#api, place, message, this.#logger);
  }

  public responder(target: ProviderReference, person: ProviderReference): MessageResponder {
    const { channel, threadTs } = parseSlackDeliveryTarget(target);
    return new SlackResponder(this.answering(person.id, { channel, threadTs }));
  }

  /** A channel or a direct chat by its id: C…, G… or D…. */
  public named(id: string): NamedChat | undefined {
    if (!/^[CDG][A-Z0-9]+$/u.test(id)) return undefined;
    return {
      key: conversationKey({ channel: id, threadTs: undefined }),
      target: slackDeliveryTarget(id, isDirectChat(id) ? "im" : "channel"),
    };
  }

  /** A direct chat, or a thread of a channel, as Slack's API names it. */
  public idsOf(key: string): string | undefined {
    const place = slackPlaceOf(key);
    if (place === undefined) return undefined;
    return idList([
      ["channel", place.channel],
      ["thread_ts", place.threadTs],
    ]);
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
    if (channelType === "im" || !(await this.admits(owner, beside))) return undefined;
    const threadTs = await this.#api.postMessage(
      { channel, threadTs: undefined },
      { text: escapeSlackEntities(title) },
    );
    return {
      key: conversationKey({ channel, threadTs }),
      title,
      target: slackDeliveryTarget(channel, channelType, threadTs),
    };
  }

  /** Only a message, or a mention, can be Wirebot's. */
  private async handleEvent(event: SlackEvent, bot: BotIdentity, decide: Decide): Promise<void> {
    if (event.type === "message") {
      await this.handleMessage(event as SlackMessageEvent, bot, decide);
    } else if (event.type === "app_mention") {
      await this.handleMention(event as SlackMessageEvent, bot, decide);
    } else {
      decide(false);
      const { type, old_channel_id: before, new_channel_id: now } = event;
      if (type === "channel_id_changed" && before !== undefined && now !== undefined) {
        this.#admission.moved({ kind: "channel", id: before }, now);
      }
    }
  }

  /**
   * The message that invites the bot to a channel comes as a mention only. An
   * edit that adds a mention does too, and is no new message.
   */
  private async handleMention(
    event: SlackMessageEvent,
    bot: BotIdentity,
    decide: Decide,
  ): Promise<void> {
    if (event.edited !== undefined) {
      decide(false);
      return;
    }
    await sleep(mentionGraceMs);
    await this.handleMessage({ ...event, channel_type: "channel" }, bot, decide);
  }

  /** A message, or the mention that is its twin: the first of the two is taken, and both are given its verdict. */
  private async handleMessage(
    event: SlackMessageEvent,
    bot: BotIdentity,
    decide: Decide,
  ): Promise<void> {
    const key = `${event.channel}:${event.ts}`;
    const twin = this.#verdicts.get(key);
    if (twin !== undefined) {
      void twin.then(decide);
      return;
    }
    const verdict = Promise.withResolvers<boolean>();
    this.#verdicts.set(key, verdict.promise);
    trimInsertionOrderedMap(this.#verdicts, rememberedEvents);
    void verdict.promise.then(decide);
    try {
      await this.takeMessage(event, bot, () => verdict.resolve(true));
    } finally {
      verdict.resolve(false);
    }
  }

  /** `taken` is called once the message is Wirebot's to answer. */
  private async takeMessage(
    event: SlackMessageEvent,
    bot: BotIdentity,
    taken: () => void,
  ): Promise<void> {
    const userId = event.user;
    if (userId === undefined) return;
    const place = conversationOf(event);
    const isForUs = (): boolean =>
      isForBot(event, bot.userId, this.#questions.takesWriting(userId, place));
    const chat = conversationKey(place);
    const arrival = isForUs() ? this.#inbox?.arriving(chat) : undefined;
    if (arrival === undefined) return;
    const read = async (): Promise<InboundMessage | undefined> =>
      // A message just before this one may have answered the question that made this one ours.
      isForUs() ? await this.read(event, userId, bot, taken) : undefined;
    if (this.#inbound.reading(event, bot).urgent) await this.#arrivals.takeNow(chat, arrival, read);
    else await this.#arrivals.take(chat, arrival, read);
  }

  /** A message as the core takes it; undefined when there is nothing for it, or its sender was told why not. */
  private async read(
    event: SlackMessageEvent,
    userId: string,
    bot: BotIdentity,
    taken: () => void,
  ): Promise<InboundMessage | undefined> {
    const place = { channel: event.channel, threadTs: event.thread_ts };
    const tell = async (text: string): Promise<void> =>
      await this.#api.postEphemeral(place, userId, { text });
    if (!(await this.#authorization.letsIn(userId, event.channel, tell))) return undefined;
    const responder = new SlackResponder(this.answering(userId, conversationOf(event)));
    const message = await this.#inbound.message(event, userId, bot, responder);
    if (message === undefined) return undefined;
    taken();
    if (message.command === undefined || message.address.isPrivate) return message;
    const inThread = event.thread_ts !== undefined;
    const refusal = mentionedCommandRefusal(message.command.name, inThread);
    if (refusal === undefined) return message;
    await tell(refusal);
    return undefined;
  }

  private async handleSlashCommand(payload: SlackSlashCommandPayload): Promise<void> {
    const { user_id: userId, channel_id: channel, response_url: responseUrl } = payload;
    if (userId === undefined || channel === undefined) return;
    const place = { channel, threadTs: undefined };
    const chat = conversationKey(place);
    const arrival = this.#inbox?.arriving(chat);
    if (arrival === undefined) return;
    const command = parseSlashCommand(payload.text ?? "");
    await this.#arrivals.takeNow(
      chat,
      arrival,
      async () => await this.readSlashCommand(command, userId, place, responseUrl),
    );
  }

  private async readSlashCommand(
    command: InboundCommand,
    userId: string,
    place: SlackPlace,
    responseUrl: string | undefined,
  ): Promise<InboundMessage | undefined> {
    const isDirect = isDirectChat(place.channel);
    const responder = new SlackCommandResponder(this.answering(userId, place), {
      responseUrl,
      isDirect,
    });
    const tell = async (text: string): Promise<void> => await responder.tellAlone(text);
    if (!(await this.#authorization.letsIn(userId, place.channel, tell))) return undefined;
    const refusal = isDirect ? undefined : slashCommandRefusal(command.name);
    if (refusal === undefined) {
      return await this.#inbound.command(command, userId, place, responder);
    }
    await tell(refusal);
    return undefined;
  }

  /** A press of one of Wirebot's own controls. */
  private async handlePress(press: SlackPress): Promise<void> {
    const { actionId, userId, place } = press;
    const tell = async (text: string): Promise<void> =>
      await this.#api.postEphemeral(place, userId, { text });
    if (!(await this.#authorization.letsIn(userId, place.channel, tell))) return;
    if (isQuestionAction(actionId)) await this.#questions.press(press);
    else if (actionId.startsWith(commandActionPrefix)) await this.handleCommandPress(press);
    else if (actionId.startsWith(slackConfigActionPrefix)) {
      if (!this.#authorization.isOwner(userId)) await tell(ownerOnlyText);
      else if ((await this.#configUi?.press(press)) !== true) await tell(staleMenuText);
    }
  }

  private async handleCommandPress(press: SlackPress): Promise<void> {
    const { userId, value, label, message } = press;
    const { channel } = press.place;
    const command = decodeCommandAction(value);
    if (command === undefined) return;
    const isDirect = isDirectChat(channel);
    // The button's message is in the thread, or begins it.
    const place = {
      channel,
      threadTs: isDirect ? undefined : (press.place.threadTs ?? message.ts),
    };
    const answering = this.answering(userId, place);
    const responder = isDirect
      ? new SlackResponder(answering)
      : new SlackPressResponder(
          answering,
          `${await this.directory.personName(userId)} pressed ${label}.`,
        );
    await this.deliver(await this.#inbound.command(command, userId, place, responder));
  }

  /** Hand a message to the core, and tell its sender what went wrong there. */
  private async deliver(message: InboundMessage): Promise<void> {
    const { address, sender, command, text, attachments, responder } = message;
    this.#logger.info("Slack message received", {
      userId: sender.id,
      userName: sender.displayName,
      conversation: address.key,
      ...(command === undefined ? {} : { command: command.name }),
      chars: text.length,
      attachments: attachments.length,
    });
    try {
      // The core refuses this command to anyone else, and in any other place.
      const isOwners = address.isPrivate && this.#authorization.isOwner(sender.id);
      const configUi = command?.name === "config" && isOwners ? this.#configUi : undefined;
      if (configUi === undefined || address.deliveryTarget === undefined) {
        await this.#inbox?.received(message);
      } else {
        const { channel } = parseSlackDeliveryTarget(address.deliveryTarget);
        await configUi.open({ channel, threadTs: undefined }, sender.id);
      }
    } catch (error) {
      this.#logger.error("Slack message handler failed", error, { conversation: address.key });
      await responder.sendText(`Bridge error: ${errorMessage(error)}`).catch(() => undefined);
    }
  }

  private answering(userId: string, place: SlackPlace): ResponderOptions {
    return {
      api: this.#api,
      questions: this.#questions,
      place,
      userId,
      logger: this.#logger.child({ userId, conversation: conversationKey(place) }),
    };
  }
}
