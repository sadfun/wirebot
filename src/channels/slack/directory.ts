/**
 * Slack's people and channels: what they are called, asked once in a while,
 * and whom the owner could let in.
 */
import type { WebClient } from "@slack/web-api";
import { type Directory, type Known, ownWorkspace, type Subject } from "../../core/access.js";
import { trimInsertionOrderedMap } from "../../shared/collections.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { slackErrorCode } from "./api.js";
import { type Listed, Listing, pageSize } from "./listing.js";
import { slackbot } from "./message.js";

/** Subset of what Slack says of a person. */
export interface SlackPerson {
  readonly id?: string;
  /** Their workspace. */
  readonly team_id?: string;
  /** Their handle. */
  readonly name?: string;
  readonly real_name?: string;
  readonly deleted?: boolean;
  readonly is_bot?: boolean;
  readonly is_stranger?: boolean;
  readonly is_restricted?: boolean;
  readonly is_ultra_restricted?: boolean;
  readonly profile?: Readonly<{
    display_name?: string;
    real_name?: string;
    title?: string;
    image_72?: string;
    image_48?: string;
  }>;
}

/** Subset of what Slack says of a channel. */
interface SlackChannelInfo {
  readonly id?: string;
  /** A direct chat has none. */
  readonly name?: string;
  readonly num_members?: number;
  /** Whether the bot is in it. */
  readonly is_member?: boolean;
}

/** The workspace the bot is in. */
export interface SlackTeam {
  readonly id: string;
  readonly name: string;
}

/** Deactivations and role changes must take effect without a restart. */
const keptForMs = 10 * 60_000;
const keptLimit = 1_000;
/** What Slack says of someone the bot cannot see, such as an outsider of Slack Connect. */
const unknownPerson = ["user_not_found", "user_not_visible"];
/** The same of a channel; an app without `channels:read` sees none. */
const unknownChannel = ["channel_not_found", "missing_scope"];
/** How many people, and how many channels, are shown before anything is typed. */
const shownAtFirst = 9;
const shownFound = 50;

export class SlackDirectory implements Directory {
  public readonly kinds = ["person", "channel", "workspace"] as const;
  readonly #web: WebClient;
  readonly #lists: WebClient;
  readonly #logger: Logger;
  readonly #people = new Answers(async (id) => await this.askPerson(id));
  readonly #channels = new Answers(async (id) => await this.askChannel(id));
  readonly #allPeople: Listing;
  readonly #allChannels: Listing;
  #team: SlackTeam | undefined;

  /** `lists` is the client for the long lists (see `slackListClient`). */
  public constructor(web: WebClient, lists: WebClient, logger: Logger) {
    this.#web = web;
    this.#lists = lists;
    this.#logger = logger;
    this.#allPeople = new Listing(async (cursor) => {
      const { members = [], response_metadata: meta } = await lists.users.list({
        limit: pageSize,
        ...(cursor === undefined ? {} : { cursor }),
      });
      return {
        items: members.flatMap((person) => this.listedPerson(person)),
        next: meta?.next_cursor,
      };
    }, logger);
    this.#allChannels = new Listing(async (cursor) => {
      const { channels = [], response_metadata: meta } = await lists.conversations.list({
        types: "public_channel,private_channel",
        exclude_archived: true,
        limit: pageSize,
        ...(cursor === undefined ? {} : { cursor }),
      });
      return { items: channels.flatMap(listedChannel), next: meta?.next_cursor };
    }, logger);
  }

  public signedInTo(team: SlackTeam): void {
    this.#team = team;
  }

  /** The bot's workspace; undefined until the bot has signed in. */
  public get team(): SlackTeam | undefined {
    return this.#team;
  }

  /** A person as Slack described them lately; undefined for one it does not know, or does not show the bot. */
  public async person(id: string): Promise<SlackPerson | undefined> {
    return await this.#people.about(id);
  }

  public async personName(id: string): Promise<string> {
    // A lookup that failed is tried again next time, so an id is not kept as a name.
    const person = await this.person(id).catch((error: unknown) => {
      this.#logger.debug("Slack user lookup failed", { userId: id, error: errorMessage(error) });
      return undefined;
    });
    const { profile, real_name: realName, name } = person ?? {};
    return firstName(profile?.display_name, profile?.real_name, realName, name) ?? id;
  }

  public async channelName(id: string): Promise<string | undefined> {
    const channel = await this.#channels.about(id).catch((error: unknown) => {
      this.#logger.debug("Slack channel lookup failed", {
        channelId: id,
        error: errorMessage(error),
      });
      return undefined;
    });
    return channel?.name === undefined ? undefined : `#${channel.name}`;
  }

  public async search(words: string): Promise<readonly Known[]> {
    const workspace = knownWorkspace(this.signedIn());
    const sought = words.trim().replace(/^[@#]/u, "").toUpperCase();
    const [byId, people, channels] = await Promise.all([
      this.byId(sought),
      this.#allPeople.items(),
      this.#allChannels.items(),
    ]);
    if (sought.length === 0) {
      return [workspace, ...[channels, people].flatMap(atFirst)];
    }
    const whole: Listed = { known: workspace, names: [workspace.name, workspace.id], likely: true };
    const found = [whole, ...people, ...channels]
      .map(({ known, names }) => ({ known, rank: rank(names, sought) }))
      .filter((match) => match.rank !== unlike)
      .toSorted((left, right) => left.rank - right.rank || byName(left.known, right.known))
      .map(({ known }) => known)
      .slice(0, shownFound);
    if (byId !== undefined) return [byId, ...found.filter(({ id }) => id !== byId.id)];
    if (found.length === 0 && !(this.#allPeople.isRead && this.#allChannels.isRead)) {
      throw new Error("Slack is still listing its people and channels.");
    }
    return found;
  }

  public async lookUp({ kind, id }: Subject): Promise<Known | undefined> {
    const team = this.signedIn();
    if (kind === "workspace") {
      return [team.id, ownWorkspace].includes(id) ? knownWorkspace(team) : undefined;
    }
    if (kind === "person") {
      const person = await this.person(id);
      return person === undefined ? undefined : knownPerson({ ...person, id }, team.id);
    }
    if (kind !== "channel") return undefined;
    const channel = await this.#channels.about(id);
    return channel?.name === undefined ? undefined : knownChannel(channel, id, channel.name);
  }

  /**
   * Whether someone of the workspace may write in a channel now: in a private
   * one, as in a group direct message, its members alone may, and in any other
   * its guests too only as members. An app without the scope to ask cannot
   * tell, and takes it that they may.
   */
  public async mayWrite(userId: string, channel: string): Promise<boolean> {
    try {
      const { channel: info } = await this.#lists.conversations.info({ channel });
      const person = await this.person(userId);
      const isOpen = info?.is_private === false && person !== undefined && !isGuest(person);
      return isOpen || (await this.isMember(userId, channel));
    } catch (error) {
      const code = slackErrorCode(error);
      // What Slack says of a private channel that the bot is in no more.
      if (code === "channel_not_found") return false;
      if (code === "missing_scope") return true;
      throw error;
    }
  }

  private async isMember(userId: string, channel: string): Promise<boolean> {
    let cursor: string | undefined;
    do {
      const { members = [], response_metadata: meta } = await this.#lists.conversations.members({
        channel,
        limit: pageSize,
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (members.includes(userId)) return true;
      cursor = meta?.next_cursor;
    } while (cursor !== undefined && cursor.length > 0);
    return false;
  }

  /** Whom an id typed whole names: someone of another workspace too, as nobody types one by chance. */
  private async byId(id: string): Promise<Known | undefined> {
    if (!/^[UWCG][A-Z0-9]{6,}$/u.test(id)) return undefined;
    const kind = /^[UW]/u.test(id) ? "person" : "channel";
    try {
      if (kind === "person" && isNobody(await this.person(id))) return undefined;
      return await this.lookUp({ kind, id });
    } catch (error) {
      this.#logger.debug("Slack did not say whose an id is", { id, error: errorMessage(error) });
      return undefined;
    }
  }

  private signedIn(): SlackTeam {
    if (this.#team === undefined) throw new Error("Slack is not connected yet.");
    return this.#team;
  }

  private async askPerson(id: string): Promise<SlackPerson | undefined> {
    return await unlessRefused(unknownPerson, async () => {
      const { user } = await this.#web.users.info({ user: id });
      return user;
    });
  }

  private async askChannel(id: string): Promise<SlackChannelInfo | undefined> {
    return await unlessRefused(unknownChannel, async () => {
      const { channel } = await this.#web.conversations.info({
        channel: id,
        include_num_members: true,
      });
      return channel;
    });
  }

  /** One of the workspace's own people, for the list. */
  private listedPerson(person: SlackPerson): readonly Listed[] {
    const { id, name = "", real_name: realName = "", profile = {} } = person;
    const team = this.signedIn().id;
    const standing = standingOf(person, team);
    if (id === undefined || standing === undefined) return [];
    return [
      {
        known: knownPerson({ ...person, id }, team),
        names: [profile.display_name ?? "", profile.real_name ?? realName, name],
        likely: standing === "member",
      },
    ];
  }
}

/** What Slack answers about an id, kept for some minutes. Asked by many at once, it is asked once. */
class Answers<T> {
  readonly #ask: (id: string) => Promise<T>;
  readonly #kept = new Map<string, Readonly<{ answer: Promise<T>; at: number }>>();

  public constructor(ask: (id: string) => Promise<T>) {
    this.#ask = ask;
  }

  public async about(id: string): Promise<T> {
    const kept = this.#kept.get(id);
    if (kept !== undefined && Date.now() - kept.at < keptForMs) return await kept.answer;
    const answer = this.#ask(id);
    this.#kept.delete(id);
    this.#kept.set(id, { answer, at: Date.now() });
    trimInsertionOrderedMap(this.#kept, keptLimit);
    try {
      return await answer;
    } catch (error) {
      if (this.#kept.get(id)?.answer === answer) this.#kept.delete(id);
      throw error;
    }
  }
}

/**
 * What a person is to the bot's workspace; undefined for bots, for who has
 * left it, and for who is of another one: Slack Connect brings those into
 * shared channels.
 */
export function standingOf(
  person: SlackPerson | undefined,
  teamId: string,
): "member" | "guest" | undefined {
  if (isNobody(person) || person?.is_stranger === true || person?.team_id !== teamId) {
    return undefined;
  }
  return isGuest(person) ? "guest" : "member";
}

/** Whether there is no person behind an account: nobody knows it, it is a bot's, or it is deactivated. */
export function isNobody(person: SlackPerson | undefined): boolean {
  return (
    person === undefined ||
    person.deleted === true ||
    person.is_bot === true ||
    person.id === slackbot
  );
}

/** Whether someone is a guest, of one channel or of several. */
function isGuest(person: SlackPerson): boolean {
  return person.is_restricted === true || person.is_ultra_restricted === true;
}

function knownPerson(person: SlackPerson & { readonly id: string }, teamId: string): Known {
  const { id, name, real_name: realName, profile = {} } = person;
  const picture = profile.image_72 ?? profile.image_48;
  return {
    kind: "person",
    id,
    name: firstName(profile.real_name, realName, profile.display_name, name) ?? id,
    ...detailOf(
      name === undefined ? "" : `@${name}`,
      person.team_id === teamId ? "" : "From another workspace",
      isGuest(person) ? "Guest" : "",
      oneLine(profile.title ?? ""),
    ),
    ...(picture === undefined ? {} : { picture }),
  };
}

function listedChannel(channel: SlackChannelInfo): readonly Listed[] {
  const { id, name, is_member: isIn = false } = channel;
  if (id === undefined || name === undefined) return [];
  return [{ known: knownChannel(channel, id, name), names: [name], likely: isIn }];
}

function knownChannel(channel: SlackChannelInfo, id: string, name: string): Known {
  const { num_members: members, is_member: isIn = false } = channel;
  return {
    kind: "channel",
    id,
    name: `#${name}`,
    ...detailOf(
      members === undefined ? "" : `${members} ${members === 1 ? "member" : "members"}`,
      isIn ? "" : "Invite the bot there",
    ),
  };
}

function knownWorkspace({ id, name }: SlackTeam): Known {
  return {
    kind: "workspace",
    id,
    name,
    detail: "Everyone in the workspace, guests excepted",
  };
}

function detailOf(...parts: readonly string[]): { readonly detail?: string } {
  const detail = parts.filter((part) => part.length > 0).join(" · ");
  return detail.length === 0 ? {} : { detail };
}

function atFirst(items: readonly Listed[]): readonly Known[] {
  return items
    .filter(({ likely }) => likely)
    .map(({ known }) => known)
    .toSorted(byName)
    .slice(0, shownAtFirst);
}

const unlike = 3;

/** How like the words a name is: 0 when it begins so, 1 when a word in it does, 2 when it has them elsewhere. */
function rank(names: readonly string[], sought: string): number {
  return Math.min(
    ...names.map((name) => {
      const given = name.toUpperCase();
      if (given.startsWith(sought)) return 0;
      if (given.split(/[\s._-]+/u).some((word) => word.startsWith(sought))) return 1;
      return given.includes(sought) ? 2 : unlike;
    }),
  );
}

function byName(left: Known, right: Known): number {
  return left.name.localeCompare(right.name);
}

/** What Slack answers; undefined when it refuses with one of these. */
async function unlessRefused<T>(
  codes: readonly string[],
  ask: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await ask();
  } catch (error) {
    if (codes.includes(slackErrorCode(error) ?? "")) return undefined;
    throw error;
  }
}

/** The first that says anything. */
function firstName(...names: readonly (string | undefined)[]): string | undefined {
  return names.map((name) => oneLine(name ?? "")).find((name) => name.length > 0);
}

/** A name on one line, so that nobody's can pass for the start of another message. */
export function oneLine(name: string): string {
  return name.replaceAll(/\s+/gu, " ").trim();
}
