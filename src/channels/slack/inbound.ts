/**
 * What people write to the bot in Slack, as the messages the core takes: the
 * words and the files, what is forwarded with them, and Slack's ids of them.
 */
import { join } from "node:path";
import type { WebClient } from "@slack/web-api";
import type { Places } from "../../core/access.js";
import type {
  InboundCommand,
  InboundMessage,
  MessageContext,
  MessageResponder,
} from "../../core/channel.js";
import { type CommandReading, readCommand } from "../../core/commands.js";
import type { Logger } from "../../shared/logger.js";
import { nativeIds } from "../native-ids.js";
import type { SlackApi, SlackPlace } from "./api.js";
import type { SlackAuthorization } from "./authorization.js";
import { attachedTo, attachmentWords, plainWords } from "./content.js";
import type { SlackDirectory } from "./directory.js";
import { receiveFiles } from "./file.js";
import {
  type BotIdentity,
  conversationOf,
  isDirectChat,
  parseSlackCommand,
  type SlackMessageEvent,
  withoutMentionOf,
} from "./message.js";
import { slackDeliveryTarget } from "./references.js";

interface SlackReading {
  readonly api: SlackApi;
  readonly web: WebClient;
  readonly directory: SlackDirectory;
  readonly authorization: SlackAuthorization;
  readonly botToken: string;
  /** Files go into a directory of their own in it, for each message. */
  readonly attachmentDirectory: string;
  readonly logger: Logger;
}

/** What a message says; `command` when it is one. */
type Content = Pick<
  InboundMessage,
  "text" | "syntheticText" | "command" | "attachments" | "context"
>;

export class SlackInbound {
  readonly #reading: SlackReading;

  public constructor(reading: SlackReading) {
    this.#reading = reading;
  }

  /** What a message to the bot is, as far as its own text tells: the ids in it are not names yet. */
  public reading(event: SlackMessageEvent, bot: BotIdentity): CommandReading {
    const command = parseSlackCommand(withoutMentionOf(bot.userId, event.text ?? ""));
    return readCommand(command, (event.files ?? []).length > 0 || attachedTo(event).length > 0);
  }

  /** A message to the bot; undefined when there is nothing in it to answer. */
  public async message(
    event: SlackMessageEvent,
    userId: string,
    bot: BotIdentity,
    responder: MessageResponder,
    places: Places,
  ): Promise<InboundMessage | undefined> {
    const content = await this.content(event, bot);
    if (content === undefined) return undefined;
    const isDirect = event.channel_type === "im";
    const place = conversationOf(event);
    const ids = this.ids(event.channel, userId, event.thread_ts, event.ts);
    return {
      ...(await this.chatWith(userId, place, isDirect, places)),
      ...content,
      context: { ...content.context, ...ids },
      responder,
      acknowledge: async () => {
        await this.#reading.web.reactions.add({
          channel: event.channel,
          timestamp: event.ts,
          name: "eyes",
        });
      },
    };
  }

  /** A command that came without a message of its own: from `/wirebot`, or a button. */
  public async command(
    command: InboundCommand,
    userId: string,
    place: SlackPlace,
    responder: MessageResponder,
    places: Places,
  ): Promise<InboundMessage> {
    return {
      ...(await this.chatWith(userId, place, isDirectChat(place.channel), places)),
      text: [`/${command.name}`, command.args].filter(Boolean).join(" "),
      command,
      attachments: [],
      context: this.ids(place.channel, userId, place.threadTs, undefined),
      responder,
    };
  }

  /** Where the message is in Slack's API, which an agent may call itself. */
  private ids(
    channel: string,
    user: string,
    threadTs: string | undefined,
    ts: string | undefined,
  ): MessageContext {
    return nativeIds("slack", [
      ["team", this.#reading.directory.signedIn().id],
      ["channel", channel],
      ["thread_ts", threadTs],
      ["ts", ts],
      ["user", user],
    ]);
  }

  private async chatWith(
    userId: string,
    { channel, threadTs }: SlackPlace,
    isDirect: boolean,
    places: Places,
  ): Promise<Pick<InboundMessage, "address" | "sender">> {
    const { directory, authorization } = this.#reading;
    const displayName = await directory.personName(userId);
    const title = isDirect ? displayName : await this.threadTitle(channel);
    return {
      address: {
        channel: "slack",
        key: conversationKey({ channel, threadTs }),
        isPrivate: isDirect,
        isGuest: false,
        // A channel is no chat of the bot's: each of its threads is one.
        ...(isDirect || threadTs !== undefined
          ? {
              deliveryTarget: slackDeliveryTarget(channel, isDirect ? "im" : "channel", threadTs),
              title,
            }
          : {}),
      },
      sender: {
        id: userId,
        displayName,
        places,
        ...(places.length === 0
          ? { lookupPlaces: () => authorization.livePlaces(userId, channel) }
          : {}),
      },
    };
  }

  private async threadTitle(channel: string): Promise<string | undefined> {
    const name = await this.#reading.directory.channelName(channel);
    return name === undefined ? undefined : `${name} › thread`;
  }

  private async content(event: SlackMessageEvent, bot: BotIdentity): Promise<Content | undefined> {
    const { api, botToken, directory, attachmentDirectory, logger } = this.#reading;
    const words = await plainWords(withoutMentionOf(bot.userId, event.text ?? ""), directory);
    const forwards = attachedTo(event);
    const files = [...(event.files ?? []), ...forwards.flatMap((forward) => forward.files ?? [])];
    if (words.length === 0 && files.length === 0 && forwards.length === 0) return undefined;

    const reading = this.reading(event, bot);
    const parsed = reading.command === undefined ? undefined : parseSlackCommand(words);
    const command = parsed === undefined ? {} : { command: parsed };
    if (!reading.whole) return { text: words, ...command, attachments: [] };

    const [received, forwarded] = await Promise.all([
      receiveFiles(files, {
        api,
        botToken,
        directory: join(attachmentDirectory, crypto.randomUUID()),
        logger,
      }),
      Promise.all(forwards.map(async (forward) => await attachmentWords(forward, directory))),
    ]);
    const said = forwarded.filter((text) => text.length > 0);
    const own = parsed?.args === "" ? "" : words;
    const written = [own, ...received.notes].filter((part) => part.length > 0).join("\n\n");
    // An upload or a forward, bare or with `/new` alone, has no words; say what it is, so that it
    // reaches the agent.
    const filler =
      received.attachments.length > 0
        ? received.attachments.map(({ description }) => `[Attached: ${description}]`).join("\n")
        : "[Forwarded message]";
    return {
      ...command,
      text: written || filler,
      syntheticText: written.length === 0,
      attachments: received.attachments,
      ...(said.length === 0
        ? {}
        : { context: { "slack.forwarded": `Forwarded with the message:\n${said.join("\n\n")}` } }),
    };
  }
}

export function conversationKey({ channel, threadTs }: SlackPlace): string {
  return `slack:${channel}:${threadTs ?? "main"}`;
}

/** The place a conversation's key names; undefined for a key of another kind. */
export function slackPlaceOf(key: string): SlackPlace | undefined {
  const [, channel, thread] = /^slack:([A-Z0-9]+):(main|\d+\.\d+)$/u.exec(key) ?? [];
  if (channel === undefined) return undefined;
  return { channel, threadTs: thread === "main" ? undefined : thread };
}
