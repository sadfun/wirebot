/**
 * What people and channels are called in Slack, asked once and remembered, and
 * the lists of them, for the owner to choose from whom to let in.
 */
import type { WebClient } from "@slack/web-api";
import { type Directory, type Known, matching, type Subject } from "../../core/access.js";
import { kept } from "../../shared/async.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { slackErrorCode } from "./api.js";
import { type SlackStanding, standingOf } from "./authorization.js";

const rememberedNames = 500;
/** How long the lists count: a big workspace takes many calls, and Slack allows some twenty a minute. */
const listsKeptMs = 10 * 60_000;
/** The most that Slack takes for channels. */
const listPage = 999;

/** Subset of what Slack says of a person. */
interface SlackPerson extends SlackStanding {
  readonly id?: string;
  readonly name?: string;
  readonly real_name?: string;
  readonly profile?: Readonly<Partial<Record<"display_name" | "real_name" | "image_72", string>>>;
}

interface SlackTeam {
  readonly id: string;
  readonly name: string;
}

export class SlackDirectory implements Directory {
  public readonly kinds = ["workspace", "channel", "person"] as const;
  readonly #web: WebClient;
  readonly #logger: Logger;
  readonly #people = new Map<string, string>();
  readonly #asking = new Map<string, Promise<SlackPerson | undefined>>();
  /** Channel → `#name`; undefined when the app may not read channels (no `channels:read`). */
  readonly #channels = new Map<string, string | undefined>();
  readonly #listed = kept(listsKeptMs, async () => await this.list());
  #team: SlackTeam | undefined;

  public constructor(web: WebClient, logger: Logger) {
    this.#web = web;
    this.#logger = logger;
  }

  public signedInTo(team: SlackTeam): void {
    this.#team = team;
  }

  /** The workspace the bot is in. */
  public signedIn(): SlackTeam {
    if (this.#team === undefined) throw new Error("Slack is not connected yet.");
    return this.#team;
  }

  public async search(words: string): Promise<readonly Known[]> {
    return matching(await this.#listed(), words);
  }

  public async lookUp({ kind, id }: Subject): Promise<Known | undefined> {
    if (kind === "workspace") return knownWorkspace(this.signedIn());
    if (kind === "person") {
      const person = await this.askAbout(id);
      return person === undefined ? undefined : knownPerson(person, id);
    }
    const name = await this.channelName(id);
    return name === undefined ? undefined : { kind, id, name };
  }

  /** The workspace, its channels that the bot may see, and its people. */
  private async list(): Promise<readonly Known[]> {
    const team = this.signedIn();
    const people = async (): Promise<readonly Known[]> => {
      const known: Known[] = [];
      for await (const page of this.#web.paginate("users.list", { limit: listPage })) {
        for (const person of (page as { members?: readonly SlackPerson[] }).members ?? []) {
          const { id } = person;
          // Slackbot alone does not say that it is a bot.
          if (id === undefined || id === "USLACKBOT") continue;
          if (standingOf(person, team.id) !== "outsider") known.push(knownPerson(person, id));
        }
      }
      return known;
    };
    const channels = async (types: string): Promise<readonly Known[]> => {
      const known: Known[] = [];
      const options = { types, exclude_archived: true, limit: listPage };
      try {
        for await (const page of this.#web.paginate("conversations.list", options)) {
          const listed = page as { channels?: readonly { id?: string; name?: string }[] };
          for (const { id, name } of listed.channels ?? []) {
            if (id !== undefined) known.push({ kind: "channel", id, name: `#${name ?? id}` });
          }
        }
      } catch (error) {
        // An app of an older manifest may not list them, and the rest is there all the same.
        if (slackErrorCode(error) !== "missing_scope") throw error;
      }
      return known;
    };
    const lists = [channels("public_channel"), channels("private_channel"), people()];
    return [knownWorkspace(team), ...(await Promise.all(lists)).flat()];
  }

  /** Ask Slack about a person now, for what may have changed: whether they are still a member. */
  public async askAbout(userId: string): Promise<SlackPerson | undefined> {
    // A thread names the same few people many times over, all of it read at once.
    const asking = this.#asking.get(userId) ?? this.ask(userId);
    this.#asking.set(userId, asking);
    try {
      return await asking;
    } finally {
      this.#asking.delete(userId);
    }
  }

  private async ask(userId: string): Promise<SlackPerson | undefined> {
    const { user } = await this.#web.users.info({ user: userId });
    const name = user === undefined ? undefined : nameOf(user);
    if (name !== undefined) remember(this.#people, userId, name);
    return user;
  }

  public async personName(userId: string): Promise<string> {
    if (!this.#people.has(userId)) {
      // A lookup that failed is tried again next time, so an id is not kept as a name.
      await this.askAbout(userId).catch((error: unknown) => {
        this.#logger.debug("Slack user lookup failed", { userId, error: errorMessage(error) });
      });
    }
    return this.#people.get(userId) ?? userId;
  }

  public async channelName(channelId: string): Promise<string | undefined> {
    if (this.#channels.has(channelId)) return this.#channels.get(channelId);
    try {
      const { channel } = await this.#web.conversations.info({ channel: channelId });
      const name = channel?.name === undefined ? undefined : `#${channel.name}`;
      remember(this.#channels, channelId, name);
      return name;
    } catch (error) {
      // Without the scope it stays nameless; any other failure is tried again next time.
      this.#logger.debug("Slack channel lookup failed", { channelId, error: errorMessage(error) });
      if (slackErrorCode(error) === "missing_scope") {
        remember(this.#channels, channelId, undefined);
      }
      return undefined;
    }
  }
}

function nameOf({ profile, real_name: realName, name }: SlackPerson): string | undefined {
  return [profile?.display_name, profile?.real_name, realName, name]
    .map((candidate) => oneLine(candidate ?? ""))
    .find((candidate) => candidate.length > 0);
}

function knownPerson(person: SlackPerson, id: string): Known {
  const detail = person.name === undefined ? undefined : `@${person.name}`;
  const picture = person.profile?.image_72;
  return { kind: "person", id, name: nameOf(person) ?? id, detail, picture };
}

function knownWorkspace({ id, name }: SlackTeam): Known {
  return { kind: "workspace", id, name, detail: "Everyone in the workspace but its guests" };
}

/** A name on one line, so that nobody's can pass for the start of another message. */
export function oneLine(name: string): string {
  return name.replaceAll(/\s+/gu, " ").trim();
}

function remember<T>(names: Map<string, T>, id: string, name: T): void {
  if (names.size >= rememberedNames) names.clear();
  names.set(id, name);
}
