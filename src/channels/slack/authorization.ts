/** Who may use the bot in Slack, and who of them runs its admin commands. */
import type { SlackConfig } from "../../config/env.js";
import { trimInsertionOrderedMap } from "../../shared/collections.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import type { SlackDirectory } from "./directory.js";

/** Subset of a Slack `users.info` user object relevant to authorization. */
export interface SlackUserProfileForAuthorization {
  readonly id?: string;
  readonly team_id?: string;
  readonly deleted?: boolean;
  readonly is_bot?: boolean;
  readonly is_stranger?: boolean;
  readonly is_restricted?: boolean;
  readonly is_ultra_restricted?: boolean;
}

const membershipCacheLimit = 1_000;
/** Deactivations and role changes must take effect without a restart. */
const membershipCacheTtlMs = 10 * 60 * 1_000;

type AuthorizationConfig = Pick<
  SlackConfig,
  "allowedUserIds" | "allowAllWorkspaceMembers" | "adminUserIds"
>;

export class SlackAuthorization {
  readonly #config: AuthorizationConfig;
  readonly #directory: SlackDirectory;
  readonly #logger: Logger;
  readonly #membership = new Map<string, Readonly<{ allowed: boolean; checkedAt: number }>>();
  #botTeamId: string | undefined;

  public constructor(config: AuthorizationConfig, directory: SlackDirectory, logger: Logger) {
    this.#config = config;
    this.#directory = directory;
    this.#logger = logger;
  }

  /** The bot's workspace, whose members are let in when all of them are. */
  public signedInTo(teamId: string | undefined): void {
    if (this.#config.allowAllWorkspaceMembers && teamId === undefined) {
      throw new Error("Slack auth.test did not identify the workspace for member authorization");
    }
    this.#botTeamId = teamId;
  }

  public get teamId(): string | undefined {
    return this.#botTeamId;
  }

  public isAllowed(userId: string): boolean | Promise<boolean> {
    if (!this.#config.allowAllWorkspaceMembers) return this.#config.allowedUserIds.has(userId);
    const cached = this.#membership.get(userId);
    if (cached !== undefined && Date.now() - cached.checkedAt < membershipCacheTtlMs) {
      return cached.allowed;
    }
    return this.checkMembership(userId);
  }

  public isAdmin(userId: string): boolean {
    return this.#config.adminUserIds?.has(userId) ?? true;
  }

  private async checkMembership(userId: string): Promise<boolean> {
    if (this.#botTeamId === undefined) return false;
    let allowed: boolean;
    try {
      allowed = isWorkspaceMember(await this.#directory.lookUp(userId), this.#botTeamId);
    } catch (error) {
      // Fail closed: an unknown user (e.g. a Slack Connect outsider the bot
      // token cannot see) is not a workspace member.
      this.#logger.debug("Slack membership lookup failed", { userId, error: errorMessage(error) });
      return false;
    }
    this.#membership.delete(userId);
    this.#membership.set(userId, { allowed, checkedAt: Date.now() });
    trimInsertionOrderedMap(this.#membership, membershipCacheLimit);
    return allowed;
  }
}

/**
 * Decide whether a user counts as a regular member of the bot's workspace.
 *
 * Socket Mode delivers events only for the installed workspace, but shared
 * channels can still surface outsiders: Slack Connect participants belong to
 * a different team, and single/multi-channel guests are not full members.
 * Bots and deactivated accounts never qualify.
 */
function isWorkspaceMember(
  user: SlackUserProfileForAuthorization | undefined,
  botTeamId: string,
): boolean {
  if (user === undefined) return false;
  if (user.deleted === true || user.is_bot === true || user.is_stranger === true) return false;
  if (user.is_restricted === true || user.is_ultra_restricted === true) return false;
  return user.team_id === botTeamId;
}
