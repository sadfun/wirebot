/**
 * The chats Wirebot can write to: each one it has talked in, as it last saw
 * it, and the channels its messengers list for the bot. An agent lists them
 * with `chats` and writes to one with `send_message`.
 */
import { z } from "zod";
import { JsonStore } from "../shared/json-store.js";
import type { Logger } from "../shared/logger.js";
import {
  type InboundMessage,
  type LostFile,
  type MessageResponder,
  type MessagingChannel,
  type OpenedChat,
  type OutboundMessage,
  type ProviderReference,
  providerReferenceSchema,
} from "./channel.js";

/** How many of the people who wrote in a chat it keeps, latest first. */
const peopleLimit = 10;
/** How many chats it keeps: past that, it forgets groups and threads before people, the quiet ones first. */
const chatLimit = 500;

const storedChatSchema = z.strictObject({
  channel: z.string().min(1),
  title: z.string().optional(),
  direct: z.boolean(),
  target: providerReferenceSchema,
  people: z.array(z.string()).max(peopleLimit),
  lastActive: z.string(),
});

type StoredChat = z.infer<typeof storedChatSchema>;

const storedSchema = z.strictObject({
  version: z.literal(1),
  chats: z.record(z.string(), storedChatSchema),
});

type Stored = z.infer<typeof storedSchema>;

export interface KnownChat {
  /** The chat's key, as `ConversationAddress.key` names it. */
  readonly id: string;
  /** The messenger: telegram, slack, discord. */
  readonly channel: string;
  readonly title: string | undefined;
  /** A direct chat with one person. */
  readonly direct: boolean;
  readonly target: ProviderReference;
  /** Who wrote to Wirebot there, latest first. */
  readonly people: readonly string[];
  /** When someone last wrote to Wirebot there; none for a channel only its messenger lists. */
  readonly lastActive: string | undefined;
}

export class Chats extends JsonStore<Stored> {
  readonly #channels: ReadonlyMap<string, MessagingChannel>;
  readonly #logger: Logger;

  public constructor(path: string, channels: readonly MessagingChannel[], logger: Logger) {
    super(path, storedSchema, { version: 1, chats: {} }, logger, "Ignoring invalid chat list");
    this.#channels = new Map(channels.map((channel) => [channel.name, channel]));
    this.#logger = logger;
  }

  /** Note the chat a message came from. A guest's mention is in a chat that is not the bot's. */
  public async seen(message: InboundMessage): Promise<void> {
    const { address, sender } = message;
    if (address.isGuest || address.deliveryTarget === undefined) return;
    const known = this.state.chats[address.key];
    const title = address.title ?? known?.title;
    const chat: StoredChat = {
      channel: address.channel,
      ...(title === undefined ? {} : { title }),
      direct: address.isPrivate,
      target: address.deliveryTarget,
      people: [sender.displayName, ...(known?.people ?? [])]
        .filter((name, index, names) => name.length > 0 && names.indexOf(name) === index)
        .slice(0, peopleLimit),
      lastActive: new Date().toISOString(),
    };
    await this.persist({ version: 1, chats: latest({ ...this.state.chats, [address.key]: chat }) });
  }

  /** Whether someone has talked to Wirebot in the chat. */
  public knows(key: string): boolean {
    return this.state.chats[key] !== undefined;
  }

  /** What a chat is called, as it was when someone last wrote there. */
  public titleOf(key: string): string | undefined {
    return this.state.chats[key]?.title;
  }

  /** Every chat, latest first, then the channels only a messenger lists. */
  public async list(): Promise<readonly KnownChat[]> {
    const listed = await Promise.all(
      [...this.#channels.values()].map(async (channel) => await this.listed(channel)),
    );
    // A messenger's title is its current one; a stored one is as the chat last wrote.
    const titles = new Map(listed.flat().map((chat) => [chat.id, chat.title]));
    // Read once the messengers have answered: a chat may have been noted meanwhile.
    const stored = this.state.chats;
    const known = Object.entries(stored)
      .sort(([, left], [, right]) => right.lastActive.localeCompare(left.lastActive))
      .map(([id, chat]) => ({ ...knownChat(id, chat), title: titles.get(id) ?? chat.title }));
    return [...known, ...listed.flat().filter((chat) => stored[chat.id] === undefined)];
  }

  public async find(id: string): Promise<KnownChat | undefined> {
    const known = this.state.chats[id];
    if (known !== undefined) return knownChat(id, known);
    return (await this.list()).find((chat) => chat.id === id);
  }

  /**
   * Open a chat beside another, where its messenger has room for one, and
   * note it among the chats. Undefined where there is none, or it could not
   * be opened.
   */
  public async openBeside(
    besideKey: string,
    beside: ProviderReference,
    owner: ProviderReference,
    title: string,
  ): Promise<OpenedChat | undefined> {
    const channel = this.#channels.get(beside.provider);
    const opened = await channel?.openChat?.(beside, owner, title).catch((error: unknown) => {
      this.#logger.warn("Could not open a chat beside another", { chat: besideKey, error });
      return undefined;
    });
    if (channel === undefined || opened === undefined) return undefined;
    const known = this.state.chats[besideKey];
    const chat: StoredChat = {
      channel: channel.name,
      title: opened.title,
      direct: known?.direct ?? false,
      target: opened.target,
      people: known?.people ?? [],
      lastActive: new Date().toISOString(),
    };
    await this.persist({ version: 1, chats: latest({ ...this.state.chats, [opened.key]: chat }) });
    return opened;
  }

  /** Post a message as the bot; resolves with the files that did not go. */
  public async publish(
    target: ProviderReference,
    message: OutboundMessage,
  ): Promise<readonly LostFile[]> {
    return await this.channel(target).publish(target, message);
  }

  /** Answer a person in a chat without a message of theirs to answer. */
  public responder(target: ProviderReference, person: ProviderReference): MessageResponder {
    return this.channel(target).responder(target, person);
  }

  private channel(target: ProviderReference): MessagingChannel {
    const channel = this.#channels.get(target.provider);
    if (channel === undefined) throw new Error(`Wirebot is not connected to ${target.provider}.`);
    return channel;
  }

  /** The channels a messenger lists for the bot; none when it lists none, or cannot now. */
  private async listed(channel: MessagingChannel): Promise<readonly KnownChat[]> {
    try {
      return ((await channel.channels?.()) ?? []).map((listed) => ({
        id: listed.key,
        channel: channel.name,
        title: listed.title,
        direct: false,
        target: listed.target,
        people: [],
        lastActive: undefined,
      }));
    } catch (error) {
      this.#logger.warn("Could not list a messenger's channels", { channel: channel.name, error });
      return [];
    }
  }
}

function knownChat(id: string, chat: StoredChat): KnownChat {
  return { id, ...chat, title: chat.title };
}

/** The chats, when there are too many without the groups and threads quiet longest. */
function latest(chats: Stored["chats"]): Stored["chats"] {
  const entries = Object.entries(chats);
  if (entries.length <= chatLimit) return chats;
  return Object.fromEntries(
    entries
      .sort(
        ([, left], [, right]) =>
          Number(right.direct) - Number(left.direct) ||
          right.lastActive.localeCompare(left.lastActive),
      )
      .slice(0, chatLimit),
  );
}
