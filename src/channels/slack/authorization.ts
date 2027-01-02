/** Who is let in to the bot in Slack: its owner, and whom the owner's rules name. */
import type { Access } from "../../core/access.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import type { SlackDirectory } from "./directory.js";
import { isDirectChat } from "./message.js";

type MembershipDirectory = Pick<SlackDirectory, "signedIn" | "person">;

/** Subset of a Slack user object that says what they are to the bot's workspace. */
export interface SlackStanding {
  readonly team_id?: string;
  readonly deleted?: boolean;
  readonly is_bot?: boolean;
  readonly is_stranger?: boolean;
  readonly is_restricted?: boolean;
  readonly is_ultra_restricted?: boolean;
}

export class SlackAuthorization {
  readonly #access: Access;
  readonly #directory: MembershipDirectory;
  readonly #logger: Logger;

  public constructor(access: Access, directory: MembershipDirectory, logger: Logger) {
    this.#access = access;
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
    if (this.#access.letsIn(userId)) return true;
    const team = this.#directory.signedIn().id;
    const inChannel = isDirectChat(channel) ? [] : [{ kind: "channel", id: channel } as const];
    const places = {
      member: [...inChannel, { kind: "workspace", id: team } as const],
      guest: inChannel,
      outsider: [],
    };
    if (!this.#access.letsIn(userId, places.member)) return false;
    const standing = standingOf(await this.#directory.person(userId), team);
    // The owner can have changed any of the rules while Slack answered.
    return this.#access.letsIn(userId, places[standing]);
  }
}

type Standing = "member" | "guest" | "outsider";

/** Slack Connect can include people from other teams. */
export function standingOf(user: SlackStanding | undefined, teamId: string): Standing {
  if (user === undefined || user.team_id !== teamId) return "outsider";
  if (user.deleted === true || user.is_bot === true || user.is_stranger === true) return "outsider";
  return user.is_restricted === true || user.is_ultra_restricted === true ? "guest" : "member";
}
