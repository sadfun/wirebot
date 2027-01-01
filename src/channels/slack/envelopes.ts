/**
 * What Slack sends over Socket Mode, envelope by envelope: each is acknowledged
 * at once, an event that comes again is dropped, and the rest goes to the
 * journal, and to the connector when it is Wirebot's.
 */
import type { SocketModeClient } from "@slack/socket-mode";
import { trimInsertionOrdered } from "../../shared/collections.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import type { Decide, Journal } from "../journal.js";
import { wirebotSlashCommand } from "./commands.js";
import {
  isWirebots,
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
  readonly event_id?: unknown;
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
 * minutes, so the last 30,000 events hold every one it can repeat.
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
    const { type, body } = envelope;
    if (type === "events_api") await this.event(body as EventsPayload | undefined);
    else if (type === "interactive") await this.interaction(body as SlackInteractivePayload);
    else if (type === "slash_commands") await this.command(body as SlackSlashCommandPayload);
  }

  /**
   * First, whatever it is: an ack later than 3 seconds makes Slack send an
   * event again, and show a command or a press to the person as failed.
   */
  private acknowledge({ ack, envelope_id: envelopeId }: Envelope): void {
    if (envelopeId === undefined) return;
    void ack().catch((error: unknown) => {
      this.#logger.debug("Slack envelope acknowledgement failed", { error: errorMessage(error) });
    });
  }

  /**
   * An event Slack sends again keeps its `event_id`. A command or a press it
   * does not send again.
   */
  private cameBefore(eventId: unknown): boolean {
    if (typeof eventId !== "string") return false;
    if (this.#seen.has(eventId)) return true;
    this.#seen.add(eventId);
    trimInsertionOrdered(this.#seen, rememberedEvents);
    return false;
  }

  private async event(body: EventsPayload | undefined): Promise<void> {
    if (this.cameBefore(body?.event_id)) return;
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
    const own = isWirebots(payload);
    this.#journal.write(own ? withoutKeys(payload) : payload, own);
    const press = own ? readPress(payload) : undefined;
    if (press !== undefined) await this.#handlers.press(press);
  }

  private async command(payload: SlackSlashCommandPayload): Promise<void> {
    const own = payload.command === wirebotSlashCommand;
    this.#journal.write(own ? withoutKeys(payload) : payload, own);
    if (own) await this.#handlers.slashCommand(payload);
  }
}

/** What lets whoever has it answer as Wirebot, and the message pressed, which its person alone may see. */
const keys: ReadonlySet<string> = new Set([
  "response_url",
  "response_urls",
  "trigger_id",
  "message",
]);

/**
 * A command or a press of Wirebot's own as agents may read it: nothing in it
 * is theirs to use, and a button's address may be the one that signs its
 * person in.
 */
function withoutKeys(payload: SlackInteractivePayload | SlackSlashCommandPayload): object {
  const open = Object.fromEntries(Object.entries(payload).filter(([name]) => !keys.has(name)));
  if (!("actions" in payload)) return open;
  const actions = payload.actions?.map((action) => ({ ...action, url: undefined }));
  return { ...open, actions };
}
