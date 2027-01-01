/** A person's message as it arrives, or an album's messages as one: its files are fetched meanwhile. */
import type { Message, User } from "grammy/types";
import type { InboundMessage } from "../../core/channel.js";
import type { TelegramFileReference } from "./carried-files.js";
import type { SettledFiles } from "./inbound-files.js";
import { type NormalizedTelegramMessage, normalizeTelegramMessage } from "./message.js";
import type { TelegramPlace } from "./place.js";

type SaidContent = Pick<InboundMessage, "text" | "syntheticText" | "context" | "attachments">;

export class ArrivingMessage {
  public readonly place: TelegramPlace;
  public readonly from: User;
  readonly #messages: readonly [Message, ...Message[]];
  readonly #said: NormalizedTelegramMessage;
  /** Undefined for a message without any. */
  readonly #files: Promise<SettledFiles> | undefined;

  public constructor(
    messages: readonly [Message, ...Message[]],
    sent: { readonly place: TelegramPlace; readonly from: User },
    fetch: (files: readonly TelegramFileReference[]) => Promise<SettledFiles>,
    referenceMessages: readonly Message[] = [],
  ) {
    this.place = sent.place;
    this.from = sent.from;
    this.#messages = messages;
    this.#said = normalizeTelegramMessage(messages, referenceMessages);
    const { files } = this.#said;
    this.#files = files.length === 0 ? undefined : fetch(files);
  }

  /** The message answers and reactions go to: an album's first. */
  public get first(): Message {
    return this.#messages[0];
  }

  /** The message with the words: of an album's, the one that has the caption. */
  public get worded(): Message {
    return this.#messages.find((message) => message.caption !== undefined) ?? this.first;
  }

  /**
   * What the agent gets of it, once every file has come; one that failed is a
   * note in its place. A message without files is ready at once, for whoever
   * hands messages over to keep them in order.
   */
  public content(): SaidContent | Promise<SaidContent> {
    if (this.#files === undefined) {
      return contentOf(this.#said, { attachments: [], failures: [] });
    }
    return this.#files.then((files) => contentOf(this.#said, files));
  }
}

function contentOf(
  { text, context, syntheticText }: NormalizedTelegramMessage,
  { attachments, failures }: SettledFiles,
): SaidContent {
  return {
    text: [text, ...failures].join("\n\n"),
    syntheticText: syntheticText && failures.length === 0,
    ...(context.length === 0 ? {} : { context: { "telegram.reply": context } }),
    attachments,
  };
}
