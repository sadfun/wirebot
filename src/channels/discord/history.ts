/**
 * What was said in a server's chat around the messages to the bot. Discord is
 * asked for it with every message, so nothing is kept here and nothing said
 * while Wirebot was away is missed.
 */
import {
  type AnyThreadChannel,
  type GuildTextBasedChannel,
  type Message,
  PermissionFlagsBits,
  Status,
} from "discord.js";
import type { SaidInChat } from "../../core/channel.js";
import { withTimeout } from "../../shared/async.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { discordDisplayName, isToBot, thisBotName, wholeText } from "./message.js";

export interface EarlierTalk {
  /** Oldest first. */
  readonly said: readonly SaidInChat[];
  /** What the agent is told when it could not be read. */
  readonly problem?: string;
}

export interface HistoryOptions {
  readonly botUserId: string;
  /** Whether the bot answers this person: their messages to it are not talk around it. */
  readonly isAllowed: (userId: string) => boolean;
  readonly logger: Logger;
}

/** What one request brings at most: the end of a thread. */
const threadMessages = 100;
const cutNote = "[Older messages of this thread are left out.]\n";
/** A channel is many conversations: before a thread opened from it, its last talk alone counts. */
const channelMessages = 30;
const channelAgeMs = 24 * 60 * 60 * 1_000;
/** The message waits for its history no longer than this, and goes without it. */
const historyTimeoutMs = 10_000;
/** Names are known within a moment, or taken from the messages themselves. */
const namesTimeoutMs = 1_000;

/**
 * What was said before a message in the thread or channel it stands in. With
 * `opensChat` the message starts a thread of its own, and the senders are
 * marked as in the channel.
 */
export async function earlierTalk(
  message: Message<true>,
  opensChat: boolean,
  options: HistoryOptions,
): Promise<EarlierTalk> {
  const { channel } = message;
  const me = message.client.user;
  if (channel.permissionsFor(me)?.has(PermissionFlagsBits.ReadMessageHistory) === false) {
    return unread("the bot lacks the Read Message History permission here");
  }
  try {
    const thread = channel.isThread() ? channel : undefined;
    const [starter, latest] = await withTimeout(
      Promise.all([
        thread === undefined ? undefined : threadStarter(thread, message, options.botUserId),
        thread === undefined
          ? recentMessages(channel, message)
          : lastMessages(thread, message.id, threadMessages),
      ]),
      historyTimeoutMs,
      "Discord did not answer in time",
    );
    const around = latest.filter(
      (candidate) => candidate.id !== starter?.id && isTalk(candidate, options),
    );
    const cutAt = latest.length === threadMessages ? around[0] : undefined;
    const talk = [...(starter === undefined ? [] : [starter]), ...around];
    await learnNames(message, talk);
    const nameOf = names(talk, options.botUserId);
    const place = opensChat ? ` (in #${channel.name})` : "";
    const said = talk.map(
      (candidate): SaidInChat => ({
        id: candidate.id,
        at: candidate.createdAt.toISOString(),
        sender: `${nameOf(candidate)}${place}`,
        text: `${candidate === cutAt ? cutNote : ""}${wholeText(candidate, options.botUserId)}`,
      }),
    );
    return { said: said.filter(({ text }) => text.length > 0) };
  } catch (error) {
    options.logger.warn("Could not read a Discord chat's earlier messages", {
      channelId: channel.id,
      error: errorMessage(error),
    });
    return unread("Discord did not give them");
  }
}

function unread(why: string): EarlierTalk {
  return { said: [], problem: `Earlier messages in this Discord chat could not be read: ${why}.` };
}

/**
 * The message a person opened the thread from, whoever wrote it: it stands in
 * the channel, and says what the thread is about. A thread need not have one,
 * and it may be gone.
 */
async function threadStarter(
  thread: AnyThreadChannel,
  message: Message,
  botUserId: string,
): Promise<Message | undefined> {
  // The bot opens its threads from a message it answers, and a forum's post may begin with one.
  if (thread.ownerId === botUserId || message.id === thread.id) return undefined;
  return (await thread.fetchStarterMessage().catch(() => null)) ?? undefined;
}

async function recentMessages(
  channel: GuildTextBasedChannel,
  message: Message,
): Promise<readonly Message[]> {
  const since = message.createdTimestamp - channelAgeMs;
  const latest = await lastMessages(channel, message.id, channelMessages);
  return latest.filter((candidate) => candidate.createdTimestamp >= since);
}

async function lastMessages(
  channel: GuildTextBasedChannel,
  before: string,
  limit: number,
): Promise<readonly Message[]> {
  const page = await channel.messages.fetch({ before, limit, cache: false });
  return [...page.values()].reverse();
}

/** Other bots and webhooks count, since an alert may be what the question is about; notices of Discord's own do not. */
function isTalk(message: Message, { botUserId, isAllowed }: HistoryOptions): boolean {
  if (message.system || message.author.id === botUserId) return false;
  return !(isToBot(message, botUserId) && isAllowed(message.author.id));
}

/** Messages read back do not say what the server calls their authors, so the server is asked for those not known yet. */
async function learnNames(message: Message<true>, talk: readonly Message[]): Promise<void> {
  const unknown = new Set(
    talk
      .filter((candidate) => candidate.webhookId === null && candidate.member === null)
      .map((candidate) => candidate.author.id),
  );
  // They are asked for over the Gateway. While it is closed nobody answers, and
  // discord.js leaves the refusal unhandled, which would end the process.
  if (unknown.size === 0 || message.guild.shard.status !== Status.Ready) return;
  await message.guild.members
    .fetch({ user: [...unknown], time: namesTimeoutMs })
    .catch(() => undefined);
}

/** Two people of one name are told apart by their user names. */
function names(talk: readonly Message[], botUserId: string): (message: Message) => string {
  const authors = new Map<string, Set<string>>();
  for (const message of talk) {
    const name = discordDisplayName(message);
    authors.set(name, (authors.get(name) ?? new Set()).add(message.author.id));
  }
  return (message) => {
    if (message.author.id === botUserId) return thisBotName;
    const name = discordDisplayName(message);
    return (authors.get(name)?.size ?? 0) > 1 ? `${name} (@${message.author.username})` : name;
  };
}
