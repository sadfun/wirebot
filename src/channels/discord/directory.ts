/**
 * Discord's servers, channels and people, for the owner to let in. The client
 * keeps the servers and channels the bot sees. Discord lists a server's people
 * to no ordinary bot, but finds them by how a name begins, or anywhere by id.
 */
import {
  type Channel,
  ChannelType,
  type Client,
  DiscordAPIError,
  type Guild,
  type User,
} from "discord.js";
import { type Directory, type Known, matching, type Subject } from "../../core/access.js";

/** The channels where people can write to the bot. Their threads go with them. */
const channelTypes: ReadonlySet<ChannelType> = new Set([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
]);
/** Each is asked by itself at every search. */
const serversAsked = 10;
const pictureOptions = { size: 64, forceStatic: true } as const;

export class DiscordDirectory implements Directory {
  public readonly kinds = ["server", "channel", "person"] as const;
  readonly #client: Client;

  public constructor(client: Client) {
    this.#client = client;
  }

  public async search(words: string): Promise<readonly Known[]> {
    const { guilds, channels } = this.#client;
    const places = [...guilds.cache.map(knownServer), ...channels.cache.map(knownChannel)];
    const known = places.filter((place) => place !== undefined);
    const found = matching(known, words);
    const people = await this.people(words.replace(/^@/u, "")).catch((error: unknown) => {
      // The servers and channels are known here, whether Discord answers or not.
      if (found.length === 0) throw error;
      return [];
    });
    return [...people, ...found];
  }

  public async lookUp({ kind, id }: Subject): Promise<Known | undefined> {
    if (kind === "server") return knownServer(this.#client.guilds.cache.get(id));
    if (kind === "channel") return knownChannel(this.#client.channels.cache.get(id));
    try {
      return knownPerson(await this.#client.users.fetch(id));
    } catch (error) {
      if (error instanceof DiscordAPIError) return undefined;
      throw error;
    }
  }

  private async people(words: string): Promise<readonly Known[]> {
    if (words.length === 0) return [];
    if (/^\d{15,20}$/u.test(words)) {
      const person = await this.lookUp({ kind: "person", id: words });
      return person === undefined ? [] : [person];
    }
    const query = { query: words, limit: 10, cache: false };
    const found = await Promise.allSettled(
      this.#client.guilds.cache.first(serversAsked).map(async ({ members }) => {
        const people = await members.search(query);
        return people
          .filter(({ user }) => !user.bot)
          .map(({ user, displayName }) => ({ ...knownPerson(user), name: displayName }));
      }),
    );
    const failed = found.find((server) => server.status === "rejected");
    if (failed !== undefined && found.every(({ status }) => status === "rejected")) {
      throw failed.reason;
    }
    const people = found.flatMap((server) => (server.status === "fulfilled" ? server.value : []));
    return [...new Map(people.map((known) => [known.id, known])).values()];
  }
}

export function knownPerson(user: User): Known {
  const { id, displayName: name, username } = user;
  const picture = user.displayAvatarURL(pictureOptions);
  return { kind: "person", id, name, detail: `@${username}`, picture };
}

function knownServer(server: Guild | undefined): Known | undefined {
  // Discord does not tell the name of a server that is down.
  if (server?.available !== true) return undefined;
  const { id, name, memberCount } = server;
  const picture = server.iconURL(pictureOptions) ?? undefined;
  return { kind: "server", id, name, detail: `Server, ${memberCount} members`, picture };
}

function knownChannel(channel: Channel | undefined): Known | undefined {
  if (channel === undefined || channel.isDMBased() || channel.isThread()) return undefined;
  if (!channelTypes.has(channel.type) || !channel.viewable) return undefined;
  const { id, name, guild } = channel;
  return { kind: "channel", id, name: `#${name}`, detail: guild.name };
}
