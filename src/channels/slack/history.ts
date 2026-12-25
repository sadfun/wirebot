/**
 * What people said around a message to the bot, though not to it, asked of
 * Slack each time: the core tells what it has been given before by the ids.
 */
import type { SaidInChat } from "../../core/channel.js";
import type { SlackApi } from "./api.js";
import type { SlackAuthorization } from "./authorization.js";
import { wholeMessage } from "./content.js";
import { oneLine, type SlackDirectory } from "./directory.js";
import { isCallToBot, type SlackMessage, type SlackMessageEvent } from "./message.js";

const threadLimit = 50;
const channelLimit = 20;
/** What a channel talked about yesterday is hardly what a new message is about. */
const channelAgeSeconds = 24 * 60 * 60;

/** The history's subtypes with words in them; the others say that someone joined or renamed the channel. */
const spokenSubtypes: ReadonlySet<string | undefined> = new Set([
  undefined,
  "file_share",
  "thread_broadcast",
  "bot_message",
  "me_message",
]);

/** Who the bot is in Slack, as a person and as an app: its own messages carry either. */
export interface BotIdentity {
  readonly userId: string;
  readonly botId: string | undefined;
}

export class SlackHistory {
  readonly #api: SlackApi;
  readonly #directory: SlackDirectory;
  readonly #authorization: SlackAuthorization;

  public constructor(api: SlackApi, directory: SlackDirectory, authorization: SlackAuthorization) {
    this.#api = api;
    this.#directory = directory;
    this.#authorization = authorization;
  }

  /** The latest of the thread before a message in it, or of the channel before one that starts a thread. */
  public async before(event: SlackMessageEvent, bot: BotIdentity): Promise<readonly SaidInChat[]> {
    const { channel, thread_ts: threadTs, ts } = event;
    if (threadTs !== undefined && threadTs !== ts) {
      return await this.said(
        await this.#api.threadMessages(channel, threadTs, ts, threadLimit),
        bot,
        ts,
      );
    }
    const recent = (await this.#api.channelMessages(channel, ts, channelLimit)).filter(
      (message) => Number(ts) - Number(message.ts) <= channelAgeSeconds,
    );
    return (await this.said(recent, bot, ts)).map((said) => ({
      ...said,
      sender: `${said.sender} (in the channel, before this thread)`,
    }));
  }

  private async said(
    messages: readonly SlackMessage[],
    bot: BotIdentity,
    triggerTs: string,
  ): Promise<readonly SaidInChat[]> {
    const said = await Promise.all(
      messages
        .filter((message) => message.ts !== triggerTs && spokenSubtypes.has(message.subtype))
        .map(async (message): Promise<SaidInChat | undefined> => {
          if (await this.isKnownToBot(message, bot)) return undefined;
          return {
            id: message.ts,
            at: new Date(Number(message.ts) * 1_000).toISOString(),
            sender: await this.senderName(message),
            text: await wholeMessage(message, this.#directory),
          };
        }),
    );
    return said.filter((entry) => entry !== undefined).filter((entry) => entry.text.length > 0);
  }

  /** The bot said it, or got it as a message of its own. */
  private async isKnownToBot(message: SlackMessage, bot: BotIdentity): Promise<boolean> {
    if (message.user === bot.userId) return true;
    if (message.bot_id !== undefined) return message.bot_id === bot.botId;
    return (
      message.user !== undefined &&
      isCallToBot(message, bot.userId) &&
      (await this.#authorization.isAllowed(message.user))
    );
  }

  private async senderName(message: SlackMessage): Promise<string> {
    const appName = oneLine(message.username ?? message.bot_profile?.name ?? "");
    if (message.bot_id !== undefined && appName.length > 0) return `${appName} (bot)`;
    return message.user === undefined ? "A bot" : await this.#directory.personName(message.user);
  }
}
