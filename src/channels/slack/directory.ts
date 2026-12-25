/** What people and channels are called in Slack, asked once and remembered. */
import type { WebClient } from "@slack/web-api";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { slackErrorCode } from "./api.js";
import type { SlackUserProfileForAuthorization } from "./authorization.js";

interface JoinedChannel {
  readonly id: string;
  /** With its `#`. */
  readonly name: string;
  readonly isPrivate: boolean;
}

const rememberedNames = 500;

export class SlackDirectory {
  readonly #web: WebClient;
  readonly #logger: Logger;
  readonly #people = new Map<string, string>();
  readonly #asking = new Map<string, Promise<SlackUserProfileForAuthorization | undefined>>();
  /** Channel → `#name`; undefined when the app may not read channels (no `channels:read`). */
  readonly #channels = new Map<string, string | undefined>();

  public constructor(web: WebClient, logger: Logger) {
    this.#web = web;
    this.#logger = logger;
  }

  /** Ask Slack about a person now, for what may have changed: whether they are still a member. */
  public async lookUp(userId: string): Promise<SlackUserProfileForAuthorization | undefined> {
    // A thread names the same few people many times over, all of it read at once.
    const asking = this.#asking.get(userId) ?? this.ask(userId);
    this.#asking.set(userId, asking);
    try {
      return await asking;
    } finally {
      this.#asking.delete(userId);
    }
  }

  private async ask(userId: string): Promise<SlackUserProfileForAuthorization | undefined> {
    const { user } = await this.#web.users.info({ user: userId });
    const { display_name: displayName, real_name: realName } = user?.profile ?? {};
    const name = [displayName, realName, user?.real_name, user?.name]
      .map((candidate) => oneLine(candidate ?? ""))
      .find((candidate) => candidate.length > 0);
    if (name !== undefined) remember(this.#people, userId, name);
    return user;
  }

  public async personName(userId: string): Promise<string> {
    if (!this.#people.has(userId)) {
      // A lookup that failed is tried again next time, so an id is not kept as a name.
      await this.lookUp(userId).catch((error: unknown) => {
        this.#logger.debug("Slack user lookup failed", { userId, error: errorMessage(error) });
      });
    }
    return this.#people.get(userId) ?? userId;
  }

  /** The channels the bot is in, for an app that may read them (`channels:read`, `groups:read`). */
  public async joinedChannels(): Promise<readonly JoinedChannel[]> {
    const joined: JoinedChannel[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.#web.users.conversations({
        types: "public_channel,private_channel",
        exclude_archived: true,
        limit: 200,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const { id, name, is_private: isPrivate = false } of page.channels ?? []) {
        if (id !== undefined && name !== undefined)
          joined.push({ id, name: `#${name}`, isPrivate });
      }
      cursor = page.response_metadata?.next_cursor || undefined;
    } while (cursor !== undefined);
    return joined;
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

/** A name on one line, so that nobody's can pass for the start of another message. */
export function oneLine(name: string): string {
  return name.replaceAll(/\s+/gu, " ").trim();
}

function remember<T>(names: Map<string, T>, id: string, name: T): void {
  if (names.size >= rememberedNames) names.clear();
  names.set(id, name);
}
