/**
 * Who may use the bot in Slack: the owner, and whoever a rule lets in. A
 * channel's rule lets in the workspace's own people who write there, its
 * guests too; the workspace's its full members, wherever they write.
 */
import { type Admission, type Known, ownWorkspace } from "../../core/access.js";
import { notLetInText } from "../../core/commands.js";
import { trimInsertionOrderedMap } from "../../shared/collections.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { type SlackDirectory, standingOf } from "./directory.js";
import { isDirectChat } from "./message.js";

/** How far the rules let someone in: wherever they write, or in the one channel by its rule. */
type Reach = "everywhere" | "here";

/** Someone who writes again and again is told only once in this time that they are not let in. */
const toldForMs = 60 * 60_000;
const toldLimit = 1_000;
const unansweredText = "Slack did not say who you are just now. Try again in a minute.";

export class SlackAuthorization {
  readonly #admission: Admission;
  readonly #directory: SlackDirectory;
  readonly #logger: Logger;
  /** When each person was last told that they are not let in. */
  readonly #told = new Map<string, number>();

  public constructor(admission: Admission, directory: SlackDirectory, logger: Logger) {
    this.#admission = admission;
    this.#directory = directory;
    this.#logger = logger;
  }

  public isOwner(userId: string): boolean {
    return userId === this.#admission.owner;
  }

  /**
   * Whether work may go on for someone in a channel they once wrote in: where
   * its rule alone lets them in, they must still be able to write there.
   * Throws while Slack cannot say.
   */
  public async admits(userId: string, channel: string): Promise<boolean> {
    const reach = await this.reachOf(userId, channel);
    if (reach !== "here") return reach === "everywhere";
    if (!(await this.#directory.mayWrite(userId, channel))) return false;
    // The rule may have been taken back while Slack was asked.
    return (await this.reachOf(userId, channel)) !== undefined;
  }

  /**
   * Whether someone who writes or presses now is let in: not while Slack
   * cannot say who they are. The owner finds whoever is not among those they
   * could let in. `tell` tells them, and nobody else, why they get no answer.
   */
  public async letsIn(
    userId: string,
    channel: string,
    tell: (text: string) => Promise<void>,
  ): Promise<boolean> {
    try {
      if ((await this.reachOf(userId, channel)) !== undefined) return true;
    } catch (error) {
      this.#logger.warn("Slack did not say who someone is, so they are not let in", {
        userId,
        error: errorMessage(error),
      });
      await this.telling(userId, tell(unansweredText));
      return false;
    }
    this.#logger.warn("Someone who is not let in turned to the bot", { userId, channel });
    await this.telling(userId, this.turnAway(userId, tell));
    return false;
  }

  /** How far someone is let in, if they write in a channel; throws while Slack cannot say who they are. */
  private async reachOf(userId: string, channel: string): Promise<Reach | undefined> {
    if (this.isOwner(userId) || this.#admission.has("person", userId)) return "everywhere";
    // Slack is asked about nobody whom no rule could let in.
    if (this.reachAs("member", channel) === undefined) return undefined;
    const { team } = this.#directory;
    if (team === undefined) throw new Error("Slack is not connected yet.");
    const person = await this.#directory.person(userId);
    return this.reachAs(standingOf(person, team.id), channel);
  }

  /** The same by the rules for all who have this standing, as the rules are now. */
  private reachAs(standing: ReturnType<typeof standingOf>, channel: string): Reach | undefined {
    const workspace = this.#directory.team?.id ?? ownWorkspace;
    if (standing === "member" && this.#admission.has("workspace", workspace)) return "everywhere";
    if (standing === undefined || isDirectChat(channel)) return undefined;
    return this.#admission.has("channel", channel) ? "here" : undefined;
  }

  /** Someone who cannot be told why is not let in all the same. */
  private async telling(userId: string, told: Promise<void>): Promise<void> {
    await told.catch((error: unknown) => {
      this.#logger.warn("Someone was not told why the bot does not answer them", {
        userId,
        error: errorMessage(error),
      });
    });
  }

  private async turnAway(userId: string, tell: (text: string) => Promise<void>): Promise<void> {
    const stranger: Known = { kind: "person", id: userId, name: userId };
    const known = await this.#directory.lookUp(stranger).catch(() => undefined);
    this.#admission.met(known ?? stranger);
    const told = this.#told.get(userId);
    if (told !== undefined && Date.now() - told < toldForMs) return;
    this.#told.delete(userId);
    this.#told.set(userId, Date.now());
    trimInsertionOrderedMap(this.#told, toldLimit);
    try {
      await tell(notLetInText);
    } catch (error) {
      this.#told.delete(userId);
      throw error;
    }
  }
}
