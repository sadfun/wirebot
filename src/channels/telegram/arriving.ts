/** A person's message as it arrives, or an album's messages as one: its files are fetched meanwhile. */
import type { Message, User } from "grammy/types";
import type { InboundMessage } from "../../core/channel.js";
import type { InboundFiles, SettledFiles } from "./inbound-files.js";
import { type NormalizedTelegramMessage, normalizeTelegramMessage } from "./message.js";
import type { TelegramPlace } from "./place.js";

type SaidContent = Pick<InboundMessage, "text" | "syntheticText" | "context" | "attachments">;

export class ArrivingMessage {
  public readonly place: TelegramPlace;
  public readonly from: User;
  readonly #messages: [Message, ...Message[]];
  readonly #referenceMessages: readonly Message[];
  readonly #files: InboundFiles;

  public constructor(
    message: Message,
    sent: { readonly place: TelegramPlace; readonly from: User },
    files: InboundFiles,
    referenceMessages: readonly Message[] = [],
  ) {
    this.place = sent.place;
    this.from = sent.from;
    this.#messages = [message];
    this.#files = files;
    this.#referenceMessages = referenceMessages;
    this.fetchFiles(message);
  }

  /** The message answers and reactions go to: an album's first. */
  public get first(): Message {
    return this.#messages[0];
  }

  /** The message with the words: of an album's, the one that has the caption. */
  public get worded(): Message {
    return this.#messages.find((message) => message.caption !== undefined) ?? this.first;
  }

  /** The next message of the same album. */
  public join(message: Message): void {
    this.#messages.push(message);
    this.fetchFiles(message);
  }

  /**
   * What the agent gets of it, once every file has come; one that failed is a
   * note in its place. A message without files is ready at once, for whoever
   * hands messages over to keep them in order.
   */
  public content(): SaidContent | Promise<SaidContent> {
    const said = normalizeTelegramMessage(this.#messages, this.#referenceMessages);
    if (this.#files.isEmpty) return contentOf(said, { attachments: [], failures: [] });
    return this.#files.settled().then((files) => contentOf(said, files));
  }

  private fetchFiles(message: Message): void {
    this.#files.add(normalizeTelegramMessage([message], this.#referenceMessages).files);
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
