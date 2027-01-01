/** Who is let in to the bot in Slack: its owner, and whom the owner's rules name. */
import type { Admission } from "../../core/access.js";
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

  /** Whether someone who writes in a channel now is let in there: not while Slack cannot say. */
  public async letsIn(userId: string, channel: string): Promise<boolean> {
    try {
      return await this.stillLetsIn(userId, channel);
    } catch (error) {
      this.#logger.debug("Slack membership lookup failed", { userId, error: errorMessage(error) });
      return false;
    }
  }

  /** A channel includes local guests. The whole workspace only includes full members. */
  public async stillLetsIn(userId: string, channel: string): Promise<boolean> {
    const person = () => this.isOwner(userId) || this.#admission.has("person", userId);
    const inChannel = () => !isDirectChat(channel) && this.#admission.has("channel", channel);
    const inWorkspace = () => this.#admission.has("workspace", this.#directory.signedIn().id);
    if (person()) return true;
    if (!inChannel() && !inWorkspace()) return false;
    // The owner can change any of the three rules while Slack answers.
    const standing = await this.standing(userId);
    return (
      person() ||
      (standing !== "outsider" && inChannel()) ||
      (standing === "member" && inWorkspace())
    );
  }

  public isOwner(userId: string): boolean {
    return this.#admission.owner === userId;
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
