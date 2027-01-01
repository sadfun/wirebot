/**
 * Who is let in on Discord. The owner, and whoever a rule names, wherever
 * they write; everyone else by where they do: a rule for a channel takes in
 * its threads and posts, one for a server all its channels. A direct chat is
 * no such place.
 */
import { type Channel, type Client, PermissionFlagsBits, type User } from "discord.js";
import type { Admission } from "../../core/access.js";
import { unlessGone } from "./api.js";
import { knownPerson } from "./directory.js";

/** Where somebody writes or presses: a message, or an interaction, says it of itself. */
export interface Place {
  /** None in a direct chat. */
  readonly guildId: string | null;
  readonly channelId: string | null;
  readonly channel: Channel | null;
}

export class DiscordAccess {
  readonly #client: Client;
  readonly #admission: Admission;

  public constructor(client: Client, admission: Admission) {
    this.#client = client;
    this.#admission = admission;
  }

  public isOwner(userId: string): boolean {
    return userId === this.#admission.owner;
  }

  /** Whether what somebody writes or presses in a place counts. */
  public letsIn(userId: string, place: Place): boolean {
    return this.letsInPerson(userId) || this.letsInAllAt(place);
  }

  /** Whether somebody may still write in a channel, as they once did; throws while Discord cannot say. */
  public async admits(userId: string, channelId: string): Promise<boolean> {
    if (this.letsInPerson(userId)) return true;
    const channel = await unlessGone(this.#client.channels.fetch(channelId));
    if (channel === undefined || channel === null || channel.isDMBased()) return false;
    const { guild, guildId } = channel;
    if (!this.letsInAllAt({ guildId, channelId, channel })) return false;
    // The client is not told who leaves a server, or loses a role there, so Discord is asked.
    const member = await unlessGone(guild.members.fetch({ user: userId, force: true }));
    if (member === undefined) return false;
    return channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel) === true;
  }

  /** Somebody who is not let in turned to the bot: the owner finds them when they look. */
  public met(user: User): void {
    this.#admission.met(knownPerson(user));
  }

  private letsInPerson(userId: string): boolean {
    return this.isOwner(userId) || this.#admission.has("person", userId);
  }

  private letsInAllAt({ guildId, channelId, channel }: Place): boolean {
    if (guildId === null) return false;
    const parentId = channel?.isThread() === true ? channel.parentId : null;
    return (
      this.#admission.has("server", guildId) ||
      [channelId, parentId].some((id) => id !== null && this.#admission.has("channel", id))
    );
  }
}
