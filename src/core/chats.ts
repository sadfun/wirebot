/**
 * The chats Wirebot has talked in, each as it last saw it; and opening a chat
 * beside one, for a task the person follows there.
 */
import type { Logger } from "../shared/logger.js";
import type { Database } from "../storage/database.js";
import type { Access } from "./access.js";
import type {
  InboundMessage,
  MessageResponder,
  MessagingChannel,
  NamedChat,
  OpenedChat,
  ProviderReference,
} from "./channel.js";

/** How many of the people who wrote in a chat it keeps, latest first. */
const peopleLimit = 10;

interface KnownChat {
  /** The messenger it is in. */
  readonly channel: string;
  readonly title?: string | undefined;
  readonly direct: boolean;
  readonly target: ProviderReference;
  readonly people: readonly string[];
  readonly lastActive: string;
}

export class Chats {
  readonly #database: Database;
  readonly #access: Access;
  readonly #channels: ReadonlyMap<string, MessagingChannel>;
  readonly #logger: Logger;

  public constructor(
    database: Database,
    access: Access,
    channels: readonly MessagingChannel[],
    logger: Logger,
  ) {
    this.#database = database;
    this.#access = access;
    this.#channels = new Map(channels.map((channel) => [channel.name, channel]));
    this.#logger = logger;
  }

  /** Apply the same rules to a scheduled run, a resumed task or a new chat. */
  public async letsIn(person: ProviderReference, target: ProviderReference): Promise<boolean> {
    const { provider, id } = person;
    if (person.resource !== "user" || target.resource !== "destination") return false;
    const channel = this.#channels.get(provider);
    if (!channel || target.provider !== provider) return false;
    if (this.#access.role(provider, id)) return true;
    const places = await channel.places(id, target);
    return this.#access.role(provider, id, places) !== undefined;
  }

  public openSettings(target?: ProviderReference): Promise<void> | undefined {
    return target && this.channel(target).openSettings?.(target);
  }

  /** Note the chat a message came from. A guest's mention is in a chat that is not the bot's. */
  public seen(message: InboundMessage): void {
    const { address, sender } = message;
    if (address.isGuest || address.deliveryTarget === undefined) return;
    const known = this.known(address.key);
    const people = new Set([sender.displayName, ...(known?.people ?? [])]);
    this.keep(address.key, {
      channel: address.channel,
      title: address.title ?? known?.title,
      direct: address.isPrivate,
      target: address.deliveryTarget,
      people: [...people].filter((name) => name.length > 0).slice(0, peopleLimit),
      lastActive: new Date().toISOString(),
    });
  }

  /**
   * The chats whose ids, title or people have `words` in them, the latest used
   * first, with the ids the messenger's own API knows them by.
   */
  public find(words: string, limit: number): readonly object[] {
    // Not to lower case, where a letter may depend on its place in the word.
    const sought = words.toUpperCase();
    return this.#database
      .documents<KnownChat & { readonly key: string }>(
        "select json_set(chat, '$.key', key) from chats order by chat ->> 'lastActive' desc",
      )
      .filter(({ key, title = "", people }) =>
        [key, title, ...people].some((text) => text.toUpperCase().includes(sought)),
      )
      .slice(0, limit)
      .map(({ key, channel, title, direct, people, lastActive }) => {
        const ids = this.#channels.get(channel)?.idsOf?.(key);
        return { messenger: channel, ids, title, direct, people, last_active: lastActive };
      });
  }

  /** What a chat is called, as it was when someone last wrote there. */
  public titleOf(key: string): string | undefined {
    return this.known(key)?.title;
  }

  /** The chat an id of a messenger's own API names there; undefined when it names none. */
  public named(channel: string, id: string): NamedChat | undefined {
    return this.#channels.get(channel)?.named?.(id);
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
    if (!channel?.openChat) return undefined;
    let opened: OpenedChat | undefined;
    try {
      if (!(await this.letsIn(owner, beside))) return undefined;
      opened = await channel.openChat(beside, owner, title);
    } catch (error) {
      this.#logger.warn("Could not open a chat beside another", { chat: besideKey, error });
      return undefined;
    }
    if (!opened) return undefined;
    const known = this.known(besideKey);
    this.keep(opened.key, {
      channel: channel.name,
      title: opened.title,
      direct: known?.direct ?? false,
      target: opened.target,
      people: known?.people ?? [],
      lastActive: new Date().toISOString(),
    });
    return opened;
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

  private known(key: string): KnownChat | undefined {
    return this.#database.documents<KnownChat>("select chat from chats where key = $key", {
      key,
    })[0];
  }

  private keep(key: string, chat: KnownChat): void {
    this.#database.run("insert or replace into chats values ($key, $chat)", {
      key,
      chat: JSON.stringify(chat),
    });
  }
}
