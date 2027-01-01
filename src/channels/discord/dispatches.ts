/**
 * Discord's Gateway dispatches for the journal, in the API's own shape, taken
 * as they come and before discord.js reads them. A message or an interaction
 * waits there until the connector has said whether it was Wirebot's.
 */
import { type Client, Events } from "discord.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import type { Decide, Journal } from "../journal.js";

interface Dispatch {
  readonly t?: string | null;
  readonly d?: DispatchData;
}

interface DispatchData {
  readonly id?: string;
  readonly channel_id?: string;
  readonly author?: { readonly id?: string };
  /** An interaction's, to answer it with. */
  readonly token?: string;
  /** READY's: the servers whose state follows, each in a GUILD_CREATE. */
  readonly guilds?: readonly { readonly id?: string }[];
}

/** Of the connection, not of anybody's doing. */
const leftOut: ReadonlySet<string> = new Set(["READY", "RESUMED"]);
/** What the connector decides on, by the dispatch's `d.id`. */
const decidedOn: ReadonlySet<string> = new Set(["MESSAGE_CREATE", "INTERACTION_CREATE"]);
const ofMessages: ReadonlySet<string> = new Set([
  "MESSAGE_CREATE",
  "MESSAGE_UPDATE",
  "MESSAGE_DELETE",
]);
const waitingLimit = 1_000;
/** By then discord.js has gone through what came before it was ready, a few in each turn of the event loop. */
const catchUpMs = 10_000;

export class DiscordDispatches {
  readonly #journal: Journal;
  readonly #client: Client;
  readonly #logger: Logger;
  readonly #waiting = new Map<string, Decide>();
  /** The servers READY named, whose GUILD_CREATE is their state as the session begins, not a join. */
  #starting = new Set<string>();

  public constructor(journal: Journal, client: Client, logger: Logger) {
    this.#journal = journal;
    this.#client = client;
    this.#logger = logger;
  }

  public listen(): void {
    this.#client.on(Events.Raw, (packet: unknown) => {
      // Anything thrown here would end the process, and the packet is the one discord.js reads next.
      try {
        this.take(packet as Dispatch);
      } catch (error) {
        this.#logger.warn("A Discord dispatch was left out of the journal", {
          error: errorMessage(error),
        });
      }
    });
    this.#client.once(Events.ClientReady, () => {
      setTimeout(() => this.settle(), catchUpMs).unref();
    });
  }

  /**
   * Whether the message or the interaction of this id was Wirebot's.
   * Undefined leaves it out, as one Discord sent again.
   */
  public decided(id: string, toWirebot: boolean | undefined): void {
    const decide = this.#waiting.get(id);
    if (decide === undefined) return;
    this.#waiting.delete(id);
    if (toWirebot !== undefined) decide(toWirebot);
  }

  /**
   * What is still undecided is nobody's: discord.js gives the connector no
   * message of a channel it does not know, as one deleted meanwhile.
   */
  public settle(): void {
    for (const id of [...this.#waiting.keys()]) this.decided(id, false);
  }

  private take({ t, d }: Dispatch): void {
    if (t === "READY") this.#starting = new Set((d?.guilds ?? []).flatMap(({ id }) => id ?? []));
    if (t === "GUILD_CREATE" && d?.id !== undefined && this.#starting.delete(d.id)) return;
    if (typeof t !== "string" || leftOut.has(t) || this.isBotsOwn(t, d) || this.cameBefore(t, d)) {
      return;
    }
    const decide = this.hold(t, d);
    const id = d?.id;
    if (!decidedOn.has(t) || id === undefined) {
      decide(false);
      return;
    }
    this.wait(id, decide);
    // Once the client is ready, discord.js hands the connector the dispatch before this runs;
    // before, it keeps the dispatch until it is.
    if (this.#client.isReady()) queueMicrotask(() => this.decided(id, false));
  }

  /**
   * Wirebot's own interactions go without their token: with it an agent would
   * read the answers that are for one person alone, and give others.
   */
  private hold(t: string, d: DispatchData | undefined): Decide {
    const asItCame = this.#journal.hold({ t, d });
    if (t !== "INTERACTION_CREATE" || d === undefined) return asItCame;
    const { token: _token, ...tokenless } = d;
    const own = this.#journal.hold({ t, d: tokenless });
    return (toWirebot) => (toWirebot ? own : asItCame)(toWirebot);
  }

  private wait(id: string, decide: Decide): void {
    this.#waiting.set(id, decide);
    for (const [oldest, waiting] of this.#waiting) {
      if (this.#waiting.size <= waitingLimit) return;
      this.#waiting.delete(oldest);
      waiting(false);
    }
  }

  /** The bot's own message, or its edit or deletion of one: it comes back as the bot writes. */
  private isBotsOwn(t: string, d: DispatchData | undefined): boolean {
    const me = this.#client.user?.id;
    if (!ofMessages.has(t) || me === undefined || d === undefined) return false;
    return (d.author?.id ?? this.cachedMessage(d)?.author.id) === me;
  }

  /** A message discord.js has already: it gives it to nobody again. */
  private cameBefore(t: string, d: DispatchData | undefined): boolean {
    return t === "MESSAGE_CREATE" && d !== undefined && this.cachedMessage(d) !== undefined;
  }

  private cachedMessage({ id, channel_id: channelId }: DispatchData) {
    if (id === undefined || channelId === undefined) return undefined;
    const channel = this.#client.channels.cache.get(channelId);
    return channel?.isTextBased() === true ? channel.messages.cache.get(id) : undefined;
  }
}
