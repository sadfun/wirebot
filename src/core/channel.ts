import { z } from "zod";

export interface ConversationAddress {
  readonly channel: string;
  readonly key: string;
  readonly isPrivate: boolean;
  readonly isGuest: boolean;
  /** Provider-owned destination for messages sent without an inbound request. */
  readonly deliveryTarget?: ProviderReference;
  /** What people call the chat: a person's name for a direct chat, a group's, channel's or thread's otherwise. */
  readonly title?: string | undefined;
}

/** A channel the messenger lists for the bot, where it can post though nobody has talked to it there. */
export interface ListedChannel {
  /** Its id among the chats, as `ConversationAddress.key` names a chat. */
  readonly key: string;
  readonly title: string;
  readonly target: ProviderReference;
}

/**
 * Opaque reference owned by a messaging provider.
 *
 * Core services persist and compare these values, but only the provider that
 * created a reference may interpret its `id`.
 */
export interface ProviderReference {
  readonly provider: string;
  readonly resource: "conversation" | "destination" | "user";
  readonly id: string;
}

/**
 * An opaque provider-owned address. Wirebot core never parses `id`; an adapter may
 * use formats such as `chat:123:topic:7` or `channel:C123:thread:456`.
 */
export const providerReferenceSchema: z.ZodType<ProviderReference> = z.strictObject({
  provider: z.string().trim().min(1).max(256),
  resource: z.enum(["conversation", "destination", "user"]),
  id: z.string().min(1).max(2_048),
});

export function sameReference(left: ProviderReference, right: ProviderReference): boolean {
  return (
    left.provider === right.provider && left.resource === right.resource && left.id === right.id
  );
}

export interface SenderIdentity {
  readonly id: string;
  readonly displayName: string;
}

export interface InboundAttachment {
  readonly kind: "image" | "file" | "voice";
  readonly path: string;
  readonly description: string;
}

export interface InboundCommand {
  readonly name: string;
  readonly args: string;
}

export interface OutboundAttachment {
  readonly path: string;
  readonly filename: string;
}

/** A file that did not go with its message, which names it in the chat. */
export interface LostFile {
  readonly filename: string;
  /** Why, when the messenger or the connector can say. */
  readonly reason?: string;
}

export interface ActionButton {
  readonly label: string;
  readonly kind: "url" | "webApp";
  readonly url: string;
}

export interface SendOptions {
  readonly button?: ActionButton;
}

export interface MessageCommandAction {
  readonly label: string;
  readonly command: InboundCommand;
}

export interface OutboundMessage {
  readonly text: string;
  readonly attachments?: readonly OutboundAttachment[];
  readonly actions?: readonly MessageCommandAction[];
}

export interface ChoiceOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

/** Something a person is asked in a chat: with buttons, by writing the answer, or either. */
export interface Question {
  /** Markdown. */
  readonly prompt: string;
  readonly options: readonly ChoiceOption[];
  /** Any number of the options may be picked together. */
  readonly multiple?: boolean;
  /**
   * The person may write instead of picking: an answer of their own, or, to a
   * permission request, what to do instead. Their next message in the chat is
   * it. The core takes that message and aborts the question with
   * `WrittenAnswer`; the connector only says under the prompt that they may
   * (`writtenHint`), and lets the message through where one to the bot would
   * need a mention.
   */
  readonly written?: "answer" | "instead";
  /** Offer a button that passes on the question. */
  readonly skippable?: boolean;
  /** What is written is a secret, which the prompt does not repeat. */
  readonly secret?: boolean;
  /** Called once the prompt is in the chat: only what is written after that can answer it. */
  readonly shown?: () => void;
}

/** Why a question's signal aborted when the person wrote the answer: the prompt then shows it. */
export class WrittenAnswer {
  public readonly text: string;

  public constructor(text: string) {
    this.text = text;
  }
}

export interface ProgressAction {
  readonly label: string;
}

export interface ProgressPlanStep {
  readonly step: string;
  readonly status: "pending" | "inProgress" | "completed";
}

export interface ProgressSnapshot {
  readonly summary?: string;
  readonly message?: string;
  readonly actions: readonly ProgressAction[];
  readonly plan: readonly ProgressPlanStep[];
}

export interface OutboundStream {
  start(initialProgress?: ProgressSnapshot): Promise<void>;
  setProgress(progress: ProgressSnapshot): void;
  appendFinal(delta: string): void;
  /** Discard buffered answer text before the next progress update on transports that preview it. */
  clearFinal?(): void;
  /**
   * Deliver the reply. Its text and its files are one reply: one message where
   * the messenger's messages carry both, and as few as it allows otherwise. A
   * file that cannot go is named in the chat and holds up nothing else: those
   * it resolves with, for the agent to know of. An empty reply shows nothing.
   */
  complete(text: string, attachments?: readonly OutboundAttachment[]): Promise<readonly LostFile[]>;
  /** End with an error; `message` is shown as written, naming its source. */
  fail(message: string): Promise<void>;
}

export interface MessageResponder {
  createStream(): OutboundStream;
  sendText(text: string, options?: SendOptions): Promise<void>;
  /**
   * Ask the person the responder answers, and nobody else, and wait for as
   * long as it takes. Resolves with the ids of the options picked, or with
   * undefined when they passed on it or `signal` aborted: the question was
   * withdrawn, or answered in writing (`WrittenAnswer`). Either way the prompt
   * stays in the chat without its buttons, saying what became of it.
   */
  ask(question: Question, signal?: AbortSignal): Promise<readonly string[] | undefined>;
}

/** Ask for one of the options; undefined when none was picked. */
export async function askChoice(
  responder: Pick<MessageResponder, "ask">,
  prompt: string,
  options: readonly ChoiceOption[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  return (await responder.ask({ prompt, options }, signal))?.[0];
}

/** Named texts the agent receives beside a message's own words. */
export type MessageContext = Readonly<Record<string, string>>;

/** Something said in a chat the bot is in, though not to the bot. */
export interface SaidInChat {
  /** The messenger's id of the message, as `InboundMessage.id` is: the core keeps each once. */
  readonly id: string;
  /** When it was said, in ISO 8601. */
  readonly at: string;
  /** Who said it, as people there know them. */
  readonly sender: string;
  /** Its words, with a word on any media it carried. */
  readonly text: string;
}

export interface InboundMessage {
  readonly id: string;
  readonly address: ConversationAddress;
  readonly sender: SenderIdentity;
  readonly text: string;
  /**
   * True when `text` is channel-synthesized filler describing attached media
   * (for example a voice-message placeholder), not words the user wrote.
   */
  readonly syntheticText?: boolean;
  /**
   * The Wirebot or provider command the message is, with nothing else in it. A
   * `new` is the exception: the message is then read as any other, and what
   * follows the command in `text`, with its files and context, is the first
   * message of the new session.
   */
  readonly command?: InboundCommand;
  readonly attachments: readonly InboundAttachment[];
  /** What the agent should know with the message that the sender did not write, such as the message it replies to. */
  readonly context?: MessageContext;
  /**
   * What was said in the chat lately though not to the bot, oldest first, from
   * a messenger that can be asked for it. It may repeat what an earlier message
   * brought: the core tells by the ids. The bot's own messages, and those to
   * the bot, stay out.
   */
  readonly earlier?: readonly SaidInChat[];
  /**
   * Whether the sender may run instance-admin commands. Connectors compute it
   * from their admin configuration; the bridge enforces it once.
   */
  readonly isAdmin: boolean;
  readonly responder: MessageResponder;
  /** The message's own, from a connector that took a while to read it: the core ends it. */
  readonly arrival?: Arrival;
  /** React to this inbound message; provider credentials and IDs stay in the connector. */
  readonly react?: (reaction: string) => Promise<void>;
}

/**
 * A message or a command on its way, from when it came. A stop or a new
 * session in its chat takes back every message that came before it.
 */
export interface Arrival {
  /** Aborts when the message is taken back: the core drops it. */
  readonly signal: AbortSignal;
  done(): void;
}

/** A value a command's argument may take, for a messenger that completes it as it is typed. */
export interface Suggestion {
  readonly label: string;
  /** What the argument becomes. */
  readonly value: string;
}

/** What a connector brings to the core. */
export interface Inbox {
  /**
   * A message has come to the chat with this key and takes a while to read, its
   * files among it. Called at once, in the order messages come.
   */
  arriving(chat: string): Arrival;
  /** A message or a command to the bot. */
  received(message: InboundMessage): Promise<void>;
  /** Something said in a chat the bot is in but not to it, from a messenger that cannot be asked for it later. */
  overheard(address: ConversationAddress, said: SaidInChat): Promise<void>;
  /**
   * Values for a command's argument, best first: for `model`, the models; for
   * `login` and `logout`, the providers; for `agentCommandName`, the
   * provider's own commands. Resolves within a second or so, and with none
   * where it has none.
   */
  suggest(
    address: ConversationAddress,
    command: string,
    typed: string,
  ): Promise<readonly Suggestion[]>;
}

/** The kind of chat a command is typed in: a messenger may take it differently in a direct one. */
export type CommandPlace = Pick<ConversationAddress, "channel" | "isPrivate">;

/** How people type commands on a messenger, for texts that name one. */
interface CommandStyle {
  /** One of Wirebot's commands. */
  wirebot(command: string, isPrivate: boolean): string;
  /** A command of the provider's own, which a messenger's menu may not list. */
  agent(command: string, isPrivate: boolean): string;
}

const slashed: CommandStyle = {
  wirebot: (command) => `/${command}`,
  agent: (command) => `/${command}`,
};

/** Slack takes no slash command inside a thread, where a chat in a channel lives. */
const slackCommand = (command: string, isPrivate: boolean): string =>
  isPrivate ? `/wirebot ${command}` : `@Wirebot /${command}`;

/** One missing here types commands as Telegram does. */
const commandStyles: Readonly<Record<string, CommandStyle>> = {
  slack: { wirebot: slackCommand, agent: slackCommand },
  // Its composer completes what begins with a slash into some bot's command.
  discord: { wirebot: slashed.wirebot, agent: (command) => `/agent ${command}` },
};

export function commandText(place: CommandPlace, command: string): string {
  return (commandStyles[place.channel] ?? slashed).wirebot(command, place.isPrivate);
}

export function agentCommandText(place: CommandPlace, command: string): string {
  return (commandStyles[place.channel] ?? slashed).agent(command, place.isPrivate);
}

/** A chat a messenger opened beside another, for work that runs apart from it. */
export interface OpenedChat {
  /** Its id among the chats, as `ConversationAddress.key` names a chat. */
  readonly key: string;
  readonly title: string;
  readonly target: ProviderReference;
}

export interface MessagingChannel {
  readonly name: string;
  /** Re-check a persisted provider principal before unattended work executes. */
  isAuthorized(principal: ProviderReference): boolean | Promise<boolean>;
  /** Re-check bot-admin access before issuing or using a browser session. Fail closed if absent. */
  isAuthorizedAdmin?(principal: ProviderReference): boolean | Promise<boolean>;
  start(inbox: Inbox): Promise<void>;
  /** Post a message as the bot, its text and files as one reply's (see `OutboundStream.complete`). */
  publish(target: ProviderReference, message: OutboundMessage): Promise<readonly LostFile[]>;
  /**
   * Answer in a chat without a message to answer: streams, texts and questions
   * go to `target`, a `ConversationAddress.deliveryTarget` or an opened chat's,
   * and only `person` may answer the questions. It works for a chat of before
   * the connector last started.
   */
  responder(target: ProviderReference, person: ProviderReference): MessageResponder;
  /**
   * The web app's address, for a messenger that keeps a button to it; undefined
   * where there is none. Called after `start`, and again when a quick tunnel
   * opens at another address. It does not reject.
   */
  webAppAt?(url: string | undefined): Promise<void>;
  /** The channels the bot is in, where the messenger can list them. */
  channels?(): Promise<readonly ListedChannel[]>;
  /**
   * Open a chat beside the one `beside` names, for `owner` to follow and
   * answer: a topic in Telegram, a thread in a Slack or Discord channel.
   * Undefined where there is no room for one, as in a direct chat without
   * topics.
   */
  openChat?(
    beside: ProviderReference,
    owner: ProviderReference,
    title: string,
  ): Promise<OpenedChat | undefined>;
  stop(): Promise<void>;
}
