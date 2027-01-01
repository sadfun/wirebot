/**
 * Who is let in on Discord. The owner, and whoever a rule names, wherever
 * they write; everyone else by where they do: a rule for a channel takes in
 * its threads and posts, one for a server all its channels. A direct chat is
 * no such place.
 */
import {
  type Channel,
  ChannelType,
  type Client,
  type GuildBasedChannel,
  PermissionFlagsBits,
  type User,
} from "discord.js";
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
    const place = { guildId: channel.guildId, channelId, channel };
    if (!this.letsInAllAt(place) || !(await sees(userId, channel))) return false;
    // A rule may have been taken back while Discord was asked.
    return this.letsIn(userId, place);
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

/**
 * Whether somebody sees a channel. The client is not told who leaves a server
 * or a thread, or loses a role, so Discord is asked.
 */
async function sees(userId: string, channel: GuildBasedChannel): Promise<boolean> {
  const member = await unlessGone(channel.guild.members.fetch({ user: userId, force: true }));
  if (member === undefined) return false;
  const permissions = channel.permissionsFor(member);
  if (permissions?.has(PermissionFlagsBits.ViewChannel) !== true) return false;
  if (channel.type !== ChannelType.PrivateThread) return true;
  // It has its channel's permissions, and is for its members and its moderators alone.
  if (permissions.has(PermissionFlagsBits.ManageThreads)) return true;
  return (await unlessGone(channel.members.fetch({ member: userId, force: true }))) !== undefined;
}
