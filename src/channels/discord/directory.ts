/**
 * Discord's people and places, for the owner to let in. The servers and
 * channels are those the bot sees, which the client keeps up to date. People
 * are found in these servers by how a name of theirs begins, or anywhere by
 * their id: Discord lists a server's members to no bot without a privileged
 * intent.
 */
import { type Channel, ChannelType, type Client, type Guild, type User } from "discord.js";
import type { Directory, Known, Subject } from "../../core/access.js";
import { withTimeout } from "../../shared/async.js";
import { trimInsertionOrderedMap } from "../../shared/collections.js";
import { unlessGone } from "./api.js";
import { isSnowflake } from "./references.js";

/** The channels whose messages, threads or posts can be to the bot. */
const channelTypes: ReadonlySet<ChannelType> = new Set([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
]);
/** Each is asked by itself at every search. */
const serversAsked = 10;
const peoplePerServer = 10;
const searchTimeoutMs = 3_000;
const rememberedMs = 10 * 60_000;
const rememberedPeople = 500;
/** Large enough for a list, and still where it would move. */
const pictureOptions = { size: 64, forceStatic: true } as const;

export class DiscordDirectory implements Directory {
  public readonly kinds = ["person", "server", "channel"] as const;
  readonly #client: Client;
  /** People as Discord last told of them, and when: a page that shows them asks again and again. */
  readonly #people = new Map<string, Readonly<{ at: number; known: Known | undefined }>>();

  public constructor(client: Client) {
    this.#client = client;
  }

  public async search(words: string): Promise<readonly Known[]> {
    const sought = plain(words.trim());
    const { guilds, channels } = this.#client;
    const places = [...guilds.cache.map(knownServer), ...channels.cache.map(knownChannel)].filter(
      (known) => known !== undefined,
    );
    if (sought.length === 0) return places;
    return [
      ...(await this.people(sought)),
      ...places.filter(({ id, name }) => id === sought || plain(name).includes(sought)),
    ].toSorted((left, right) => rank(left, sought) - rank(right, sought));
  }

  public async lookUp({ kind, id }: Subject): Promise<Known | undefined> {
    const { guilds, channels } = this.#client;
    switch (kind) {
      case "person":
        return await this.person(id);
      case "server":
        return knownServer(guilds.cache.get(id));
      case "channel":
        return knownChannel(channels.cache.get(id));
      default:
        return undefined;
    }
  }

  /**
   * Whom the servers find by the beginning of a name, and whose id it is. A
   * server that does not answer in time is passed over.
   */
  private async people(sought: string): Promise<readonly Known[]> {
    const servers = this.#client.guilds.cache.first(serversAsked);
    const asked = [
      this.person(sought).then((known) => (known === undefined ? [] : [known])),
      ...servers.map(async (server) => await members(server, sought)),
    ];
    const found = await Promise.all(
      asked.map(
        async (people) => await withTimeout(people, searchTimeoutMs, "Too slow.").catch(() => []),
      ),
    );
    return [...new Map(found.flat().map((known) => [known.id, known])).values()];
  }

  private async person(id: string): Promise<Known | undefined> {
    if (!isSnowflake(id)) return undefined;
    const remembered = this.#people.get(id);
    if (remembered !== undefined && Date.now() - remembered.at < rememberedMs) {
      return remembered.known;
    }
    const user = await unlessGone(this.#client.users.fetch(id, { force: true }));
    const known = user === undefined || user.bot ? undefined : knownPerson(user);
    this.#people.delete(id);
    this.#people.set(id, { at: Date.now(), known });
    trimInsertionOrderedMap(this.#people, rememberedPeople);
    return known;
  }
}

/** Somebody by their own name, or by the one they have in a server. */
export function knownPerson(user: User, name = user.displayName): Known {
  return {
    kind: "person",
    id: user.id,
    name,
    detail: `@${user.username}`,
    picture: user.displayAvatarURL(pictureOptions),
  };
}

async function members(server: Guild, sought: string): Promise<readonly Known[]> {
  const found = await server.members.search({
    query: sought,
    limit: peoplePerServer,
    cache: false,
  });
  return found
    .filter(({ user }) => !user.bot)
    .map(({ user, displayName }) => knownPerson(user, displayName));
}

/** A server, unless it is down: Discord does not tell its name then. */
function knownServer(server: Guild | undefined): Known | undefined {
  if (server?.available !== true) return undefined;
  const { id, name, memberCount } = server;
  const picture = server.iconURL(pictureOptions);
  return {
    kind: "server",
    id,
    name,
    detail: `${memberCount.toLocaleString("en")} ${memberCount === 1 ? "member" : "members"}`,
    ...(picture === null ? {} : { picture }),
  };
}

/** A channel where people can write to the bot; a thread is let in with its channel. */
function knownChannel(channel: Channel | undefined): Known | undefined {
  if (channel === undefined || channel.isDMBased() || channel.isThread()) return undefined;
  if (!channelTypes.has(channel.type) || !channel.viewable) return undefined;
  return {
    kind: "channel",
    id: channel.id,
    name: `#${channel.name}`,
    detail: channel.guild.name,
  };
}

/** The one named just so goes first, then those whose name begins so. */
function rank({ kind, id, name, detail = "" }: Known, sought: string): number {
  // A person goes by their username too; a channel's detail is its server.
  const names = [id, plain(name), ...(kind === "person" ? [plain(detail)] : [])];
  if (names.includes(sought)) return 0;
  return names.some((one) => one.startsWith(sought)) ? 1 : 2;
}

/** A name as it is compared: `@anna` and `Anna` are one. */
function plain(name: string): string {
  return name.replace(/^[@#]/u, "").toLowerCase();
}
