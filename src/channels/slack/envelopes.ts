/**
 * What Slack sends over Socket Mode, envelope by envelope: each is acknowledged
 * at once, one that comes again is dropped, and the rest goes to the journal,
 * and to the connector when it is Wirebot's.
 */
import type { SocketModeClient } from "@slack/socket-mode";
import { trimInsertionOrdered } from "../../shared/collections.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import type { Decide, Journal } from "../journal.js";
import { wirebotSlashCommand } from "./commands.js";
import {
  isWirebotAction,
  readPress,
  type SlackInteractivePayload,
  type SlackPress,
} from "./interaction.js";
import { type BotIdentity, isBotsOwn, type SlackEvent } from "./message.js";

interface Envelope {
  readonly ack: (response?: unknown) => Promise<void>;
  readonly envelope_id?: string;
  readonly type?: string;
  readonly body?: unknown;
}

/** An Events API payload: an event, or a notice such as `app_rate_limited` that has none. */
interface EventsPayload {
  readonly type?: unknown;
  readonly event?: SlackEvent;
}

export interface SlackSlashCommandPayload {
  readonly command?: string;
  readonly text?: string;
  readonly user_id?: string;
  readonly channel_id?: string;
  readonly response_url?: string;
}

/** What the connector does with what comes. */
export interface SlackHandlers {
  /** Undefined until the bot has signed in. */
  readonly bot: () => BotIdentity | undefined;
  /** It says through `decide` whether the event was Wirebot's, every time and once. */
  readonly event: (event: SlackEvent, bot: BotIdentity, decide: Decide) => Promise<void>;
  /** Wirebot's own command, `/wirebot`. */
  readonly slashCommand: (payload: SlackSlashCommandPayload) => Promise<void>;
  /** A press of one of Wirebot's own controls. */
  readonly press: (press: SlackPress) => Promise<void>;
}

/**
 * Slack delivers at most 30,000 events an hour and repeats one within about 6
 * minutes, so the last 30,000 hold every event it can repeat.
 */
export const rememberedEvents = 30_000;

export class SlackEnvelopes {
  readonly #journal: Journal;
  readonly #handlers: SlackHandlers;
  readonly #logger: Logger;
  readonly #seen = new Set<string>();

  public constructor(journal: Journal, handlers: SlackHandlers, logger: Logger) {
    this.#journal = journal;
    this.#handlers = handlers;
    this.#logger = logger;
  }

  /** Take every envelope the socket brings, of any type. */
  public listen(socket: SocketModeClient): void {
    socket.on("slack_event", (envelope: Envelope) => {
      // A listener that throws would end in an unhandled rejection inside the client.
      void this.take(envelope).catch((error: unknown) => {
        this.#logger.error("Slack event handling failed", error);
      });
    });
  }

  private async take(envelope: Envelope): Promise<void> {
    this.acknowledge(envelope);
    if (this.cameBefore(envelope)) return;
    const { type, body } = envelope;
    if (type === "events_api") await this.event(body as EventsPayload | undefined);
    else if (type === "interactive") await this.interaction(body as SlackInteractivePayload);
    else if (type === "slash_commands") await this.command(body as SlackSlashCommandPayload);
  }

  /** First, whatever it is: Slack sends an envelope again when its ack is a few seconds late. */
  private acknowledge({ ack, envelope_id: envelopeId }: Envelope): void {
    if (envelopeId === undefined) return;
    void ack().catch((error: unknown) => {
      this.#logger.debug("Slack envelope acknowledgement failed", { error: errorMessage(error) });
    });
  }

  /**
   * An event Slack retries keeps its `event_id`; an envelope a dropped
   * connection brings again keeps its own id. Neither may run twice.
   */
  private cameBefore({ envelope_id: envelopeId, body }: Envelope): boolean {
    const eventId = (body as { event_id?: unknown } | undefined)?.event_id;
    const key =
      typeof eventId === "string"
        ? `event:${eventId}`
        : envelopeId === undefined
          ? undefined
          : `envelope:${envelopeId}`;
    if (key === undefined) return false;
    if (this.#seen.has(key)) return true;
    this.#seen.add(key);
    trimInsertionOrdered(this.#seen, rememberedEvents);
    return false;
  }

  private async event(body: EventsPayload | undefined): Promise<void> {
    const event = body?.event;
    if (event === undefined) {
      // `app_rate_limited`: Slack drops what is over the app's hourly limit, a gap in the stream.
      this.#logger.warn("Slack is dropping the app's events", { type: body?.type });
      this.#journal.write(body, false);
      return;
    }
    const bot = this.#handlers.bot();
    // The bot's own messages come back, every few seconds while one streams.
    if (bot === undefined || isBotsOwn(event, bot)) return;
    const decide = this.#journal.hold(event);
    try {
      await this.#handlers.event(event, bot, decide);
    } catch (error) {
      decide(false);
      throw error;
    }
  }

  private async interaction(payload: SlackInteractivePayload): Promise<void> {
    const press = readPress(payload);
    const own = press !== undefined && isWirebotAction(press.actionId);
    this.#journal.write(payload, own);
    if (own) await this.#handlers.press(press);
  }

  private async command(payload: SlackSlashCommandPayload): Promise<void> {
    const own = payload.command === wirebotSlashCommand;
    this.#journal.write(payload, own);
    if (own) await this.#handlers.slashCommand(payload);
  }
}
