/**
 * What people and channels are called in Slack, asked once and remembered, and
 * the lists of them, for the owner to choose from whom to let in.
 */
import type { WebClient } from "@slack/web-api";
import { type Directory, type Known, matching, type Subject } from "../../core/access.js";
import { kept, keptEach } from "../../shared/async.js";
import { trimOldest } from "../../shared/collections.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { slackErrorCode } from "./api.js";
import { type SlackStanding, standingOf } from "./authorization.js";

/**
 * How long what Slack said counts. A big workspace's lists take many calls, and
 * Slack allows some twenty a minute; who leaves it is out without a restart.
 */
const keptMs = 10 * 60_000;
const mostOfEach = 1_000;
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
  /** A person, for their name and for whether they are still a member; undefined when the bot cannot see them. */
  public readonly person = keptEach(keptMs, mostOfEach, async (id) => await this.askFor(id));
  /** A channel's `#name`; undefined when the app may not read channels (no `channels:read`). */
  readonly #channel = keptEach(keptMs, mostOfEach, async (id) => await this.askForChannel(id));
  /** What each person and channel was called last, by id. */
  readonly #names = new Map<string, string>();
  readonly #listed = kept(keptMs, async () => await this.list());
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
      const person = await this.person(id);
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

  public async personName(userId: string): Promise<string> {
    const asked = this.person(userId).then((person) => person && nameOf(person));
    return (await this.lastName(userId, asked)) ?? userId;
  }

  public async channelName(channelId: string): Promise<string | undefined> {
    return await this.lastName(channelId, this.#channel(channelId));
  }

  /** The name heard last, while it is asked anew: no message and no Stop waits for one that is known. */
  private async lastName(
    id: string,
    asked: Promise<string | undefined>,
  ): Promise<string | undefined> {
    const heard = asked.then(
      (name) => {
        if (name !== undefined) this.#names.set(id, name);
        trimOldest(this.#names, 2 * mostOfEach);
        return name;
      },
      (error: unknown) => {
        this.#logger.debug("Slack did not say a name", { id, error: errorMessage(error) });
        return undefined;
      },
    );
    return this.#names.get(id) ?? (await heard);
  }

  private async askFor(userId: string): Promise<SlackPerson | undefined> {
    try {
      return (await this.#web.users.info({ user: userId })).user;
    } catch (error) {
      // Such as an outsider of Slack Connect.
      if (["user_not_found", "user_not_visible"].includes(slackErrorCode(error) ?? "")) {
        return undefined;
      }
      throw error;
    }
  }

  private async askForChannel(channelId: string): Promise<string | undefined> {
    try {
      const { channel } = await this.#web.conversations.info({ channel: channelId });
      return channel?.name === undefined ? undefined : `#${channel.name}`;
    } catch (error) {
      if (slackErrorCode(error) === "missing_scope") return undefined;
      throw error;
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
