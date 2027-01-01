/** Who is let in to the bot in Slack: its owner, and whom the owner's rules name. */
import type { Admission, Places, Role } from "../../core/access.js";
import { trimInsertionOrderedMap } from "../../shared/collections.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { slackErrorCode } from "./api.js";
import type { SlackDirectory } from "./directory.js";
import { isDirectChat } from "./message.js";

type MembershipDirectory = Pick<SlackDirectory, "signedIn" | "askAbout">;

/** Subset of a Slack user object that says what they are to the bot's workspace. */
export interface SlackStanding {
  readonly team_id?: string;
  readonly deleted?: boolean;
  readonly is_bot?: boolean;
  readonly is_stranger?: boolean;
  readonly is_restricted?: boolean;
  readonly is_ultra_restricted?: boolean;
}

const standingCacheLimit = 1_000;
/** What Slack says of someone the bot cannot see, such as an outsider of Slack Connect. */
const unknownPerson = new Set<string | undefined>(["user_not_found", "user_not_visible"]);
/** Deactivations and role changes must take effect without a restart. */
const standingCacheTtlMs = 10 * 60 * 1_000;

export class SlackAuthorization {
  readonly #admission: Admission;
  readonly #directory: MembershipDirectory;
  readonly #logger: Logger;
  readonly #standings = new Map<string, Readonly<{ standing: Standing; checkedAt: number }>>();

  public constructor(admission: Admission, directory: MembershipDirectory, logger: Logger) {
    this.#admission = admission;
    this.#directory = directory;
    this.#logger = logger;
  }

  /** Check before reading files or acting on a button. The bridge checks again after queuing. */
  public async admit(
    userId: string,
    channel: string,
  ): Promise<{ role: Role; places: Places } | undefined> {
    const direct = this.#admission.role(userId);
    if (direct) return { role: direct, places: [] };
    const places = await this.livePlaces(userId, channel);
    const role = this.#admission.role(userId, places);
    return role && { role, places };
  }

  /** A live message can only use confirmed membership. Scheduled work retries lookup errors. */
  public async livePlaces(userId: string, channel: string): Promise<Places> {
    try {
      return await this.places(userId, channel);
    } catch (error) {
      this.#logger.debug("Slack membership lookup failed", { userId, error: errorMessage(error) });
      return [];
    }
  }

  /** Local guests count in a channel. Only full members count in the workspace. */
  public async places(userId: string, channel: string): Promise<Places> {
    const here: Places = isDirectChat(channel) ? [] : [{ kind: "channel", id: channel }];
    const all: Places = [...here, { kind: "workspace", id: this.#directory.signedIn().id }];
    // Avoid a Slack lookup when even a full member would not be admitted.
    if (!this.#admission.role(userId, all)) return [];
    const standing = await this.standing(userId);
    return standing === "member" ? all : standing === "guest" ? here : [];
  }

  private async standing(userId: string): Promise<Standing> {
    const cached = this.#standings.get(userId);
    if (cached !== undefined && Date.now() - cached.checkedAt < standingCacheTtlMs) {
      return cached.standing;
    }
    const user = await this.#directory.askAbout(userId).catch((error: unknown) => {
      if (unknownPerson.has(slackErrorCode(error))) return undefined;
      throw error;
    });
    const standing = standingOf(user, this.#directory.signedIn().id);
    this.#standings.delete(userId);
    this.#standings.set(userId, { standing, checkedAt: Date.now() });
    trimInsertionOrderedMap(this.#standings, standingCacheLimit);
    return standing;
  }
}

type Standing = "member" | "guest" | "outsider";

/** Slack Connect can include people from other teams. */
export function standingOf(user: SlackStanding | undefined, teamId: string): Standing {
  if (user === undefined || user.team_id !== teamId) return "outsider";
  if (user.deleted === true || user.is_bot === true || user.is_stranger === true) return "outsider";
  return user.is_restricted === true || user.is_ultra_restricted === true ? "guest" : "member";
}
