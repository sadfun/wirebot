import type { Access, Directory } from "./access.js";

export interface ConversationAddress {
  readonly channel: string;
  /**
   * The chat's one name, kept with all that is of the chat. Its connector alone
   * reads from it where to write, also after an update: those of before stay
   * readable. A guest's names no place.
   */
  readonly key: string;
  readonly isPrivate: boolean;
  readonly isGuest: boolean;
  /** In a Slack channel itself, which is no chat of the bot's: each of its threads is one. */
  readonly isOutsideThreads?: boolean;
  /** What people call the chat: a person's name for a direct chat, a group's, channel's or thread's otherwise. */
  readonly title?: string | undefined;
}

/**
 * Opaque reference owned by a messaging provider.
 *
 * Core services persist and compare these values, but only the provider that
 * created a reference may interpret its `id`.
 */
export interface ProviderReference {
  readonly provider: string;
  readonly resource: "conversation" | "user";
  readonly id: string;
}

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
  /** In bytes. */
  readonly size: number;
}

/** A file that did not go with its message; the chat is told of it. */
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
  /** For the person alone: the button signs in to Wirebot, and an agent reads the chat's messages. */
  readonly isPrivate?: boolean;
}

export interface MessageCommandAction {
  readonly label: string;
  readonly command: InboundCommand;
}

export interface OutboundMessage {
  readonly text: string;
  readonly attachments?: readonly OutboundAttachment[];
  /** A button under its end. */
  readonly action?: MessageCommandAction;
  /** It comes without a sound, where the messenger can do that (`sendsSilently`). */
  readonly silent?: boolean;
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
  /** What to send to be asked again, for a question of one of Wirebot's commands. */
  readonly command?: string;
  /** Called once the prompt is in the chat: only a message that comes after that can answer it. */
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
  /** What is written of the answer so far, for a preview that the answer itself takes the place of. */
  readonly answer?: string;
}

/** A reply in the making, in one place of a chat. */
export interface OutboundStream {
  /**
   * Show how far the work is, in place of what was shown before, as soon as
   * the messenger allows. What cannot be shown is passed over: the next may be.
   */
  show(progress: ProgressSnapshot): void;
  /**
   * Deliver the reply. Its text and its files are one reply: one message where
   * the messenger's messages carry both, and as few as it allows otherwise. A
   * file that cannot go is named in the chat and holds up nothing else: those
   * it resolves with, for the agent to know of. An empty reply shows nothing.
   * Either way the progress goes. It rejects when nothing at all could be
   * posted, and may then be tried again.
   */
  complete(text: string, attachments?: readonly OutboundAttachment[]): Promise<readonly LostFile[]>;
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
  /** Show for a few seconds that the bot is typing; not there where the messenger has no such thing. */
  showTyping?(): Promise<void>;
}

/** Ask for one of the options; undefined when none was picked. */
export async function askChoice(
  responder: Pick<MessageResponder, "ask">,
  question: Question,
  signal?: AbortSignal,
): Promise<string | undefined> {
  return (await responder.ask(question, signal))?.[0];
}

/** Named texts the agent receives beside a message's own words. */
export type MessageContext = Readonly<Record<string, string>>;

export interface InboundMessage {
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
  readonly responder: MessageResponder;
  /** Mark this message 👀: the agent took it into the work under way. */
  readonly acknowledge?: () => Promise<void>;
}

/** Whoever sent a message, as all of Wirebot names a person. */
export function senderOf({ address, sender }: InboundMessage): ProviderReference {
  return { provider: address.channel, resource: "user", id: sender.id };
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

/** What a message or a command reads as, its files saved; undefined when there is nothing in it for the core. */
export type Read = () => Promise<InboundMessage | undefined>;

/** Which messages one waits for, when it is not all that came to its chat before it. */
export interface TakeOptions {
  /** It waits for none of them: it takes them back, or is an answer. What comes after it waits for it all the same. */
  readonly isUrgent?: boolean;
  /** It waits only for those with the same word here, such as its sender's. */
  readonly turn?: string;
}

/** What a connector brings to the core. */
export interface Inbox {
  /**
   * Take a message or a command that came to the chat with this key. Called
   * in the order they come, before anything is awaited: a stop takes back what
   * came before it, and each is read in its turn, however long that takes. It
   * is read even when it was taken back. Resolves once the core is done with
   * it, and rejects when `read` does.
   */
  take(chat: string, read: Read, options?: TakeOptions): Promise<void>;
  /**
   * Whether a question in the chat may be answered with the person's next
   * message there: that one is to the bot, mention or not.
   */
  awaits(chat: string, personId: string): boolean;
  /**
   * Settles once the messages that came so far are with the core, or after a
   * few seconds. A connector waits for it as it stops.
   */
  settled(): Promise<void>;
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

/** A chat a messenger opened beside another, for work that runs apart from it. */
export interface OpenedChat {
  readonly key: string;
  readonly title: string;
}

/** A messenger. Each `chat` here is a `ConversationAddress.key`, also one of before the connector last started. */
export interface MessagingChannel {
  readonly name: string;
  /** Whom it lets in, and whom the owner may; undefined where there is nobody to choose from. */
  readonly access?: Access;
  readonly directory?: Directory;
  /** Whether a person is let in to a chat, before unattended work goes on for them there. */
  letsIn(person: ProviderReference, chat: string): boolean | Promise<boolean>;
  /** Connect, however long the network takes to come up, unless `ending` is aborted before. */
  start(inbox: Inbox, ending: AbortSignal): Promise<void>;
  /** Whether it can post a message without a sound (`OutboundMessage.silent`). */
  readonly sendsSilently?: boolean;
  /** Post a message as the bot, its text and files as one reply's (see `OutboundStream.complete`). */
  publish(chat: string, message: OutboundMessage): Promise<readonly LostFile[]>;
  /**
   * Answer in a chat without a message to answer: streams, texts and questions
   * go there, and only `person` may answer the questions.
   */
  responder(chat: string, person: ProviderReference): MessageResponder;
  /**
   * The web app's address, for a messenger that keeps a button to it; undefined
   * where there is none. Called after `start`, and again when a quick tunnel
   * opens at another address. It does not reject.
   */
  webAppAt?(url: string | undefined): Promise<void>;
  /**
   * The chat an id of the messenger's own API names (Telegram's chat_id, a
   * Slack channel, a Discord channel), to open one beside it; undefined when
   * it is no such id.
   */
  named?(id: string): string | undefined;
  /**
   * The ids of a chat in the messenger's own API, as "chat_id=-100123,
   * message_thread_id=7": what an agent is told of the chat its session began
   * in. Undefined for a key of no chat there, such as a guest's.
   */
  idsOf?(chat: string): string | undefined;
  /**
   * Open a chat beside another, for `owner` to follow and answer: a topic in
   * Telegram, a thread in a Slack or Discord channel. Undefined where there is
   * no room for one, as in a direct chat without topics.
   */
  openChat?(
    beside: string,
    owner: ProviderReference,
    title: string,
  ): Promise<OpenedChat | undefined>;
  /**
   * Wait until what came is with the core. The agents stop after it, and what
   * they were at is told so in its chat: a connector can write there until the
   * process ends.
   */
  stop(): Promise<void>;
}
