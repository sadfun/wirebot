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
  complete(text: string, attachments?: readonly OutboundAttachment[]): Promise<void>;
  /** End with an error; `message` is shown as written, naming its source. */
  fail(message: string): Promise<void>;
}

export interface MessageResponder {
  createStream(): OutboundStream;
  sendText(text: string, options?: SendOptions): Promise<void>;
  /**
   * Present a choice and resolve with the selected option id, or undefined
   * when nobody chose. When `signal` aborts (the requester no longer needs an
   * answer), resolve promptly and withdraw the prompt from the chat if possible.
   */
  askChoice(
    prompt: string,
    options: readonly ChoiceOption[],
    signal?: AbortSignal,
  ): Promise<string | undefined>;
}

/** Named texts the agent receives beside a message's own words. */
export type MessageContext = Readonly<Record<string, string>>;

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
  readonly command?: InboundCommand;
  readonly attachments: readonly InboundAttachment[];
  /** What the agent should know with the message that the sender did not write, such as a thread's earlier messages. */
  readonly context?: MessageContext;
  /**
   * Whether the sender may run instance-admin commands. Connectors compute it
   * from their admin configuration; the bridge enforces it once.
   */
  readonly isAdmin: boolean;
  readonly responder: MessageResponder;
  /** React to this inbound message; provider credentials and IDs stay in the connector. */
  readonly react?: (reaction: string) => Promise<void>;
}

export type MessageHandler = (message: InboundMessage) => Promise<void>;

/**
 * Presentation traits a connector declares about itself, for shared code that
 * only holds a channel name (bridge texts, Codex prompt context).
 */
export interface ChannelTraits {
  /** Render a bot command the way users invoke it on this connector. */
  commandText(command: string): string;
  /** How a command of the agent's is typed: only Wirebot's are registered with Discord. */
  agentCommandText(command: string): string;
  /** Whether Wirebot delivers local files as native attachments on this connector. */
  readonly supportsFileDelivery: boolean;
  /** Whether the first message after `new` carries the conversation so far as context. */
  readonly restartCarriesHistory: boolean;
}

const defaultTraits: ChannelTraits = {
  commandText: (command) => `/${command}`,
  agentCommandText: (command) => `/${command}`,
  supportsFileDelivery: true,
  restartCarriesHistory: false,
};

/** Static traits per connector; Telegram matches the defaults. */
const connectorTraits: Readonly<Record<string, ChannelTraits>> = {
  telegram: defaultTraits,
  slack: {
    commandText: (command) => `/wirebot ${command}`,
    agentCommandText: (command) => `/wirebot ${command}`,
    supportsFileDelivery: true,
    restartCarriesHistory: true,
  },
  discord: {
    commandText: (command) => `/wirebot ${command}`,
    agentCommandText: (command) => `/${command}`,
    supportsFileDelivery: false,
    restartCarriesHistory: false,
  },
};

export function channelTraits(channel: string): ChannelTraits {
  return connectorTraits[channel] ?? defaultTraits;
}

/** A chat a messenger opened beside another, for work that runs apart from it. */
export interface OpenedChat {
  /** Its id among the chats, as `ConversationAddress.key` names a chat. */
  readonly key: string;
  readonly title: string;
  readonly target: ProviderReference;
  /** Posts there, asking its choices of the person the chat was opened for. */
  readonly responder: MessageResponder;
}

export interface MessagingChannel {
  readonly name: string;
  /** Re-check a persisted provider principal before unattended work executes. */
  isAuthorized(principal: ProviderReference): boolean | Promise<boolean>;
  /** Re-check bot-admin access before issuing or using a browser session. Fail closed if absent. */
  isAuthorizedAdmin?(principal: ProviderReference): boolean | Promise<boolean>;
  start(handler: MessageHandler): Promise<void>;
  publish(target: ProviderReference, message: OutboundMessage): Promise<void>;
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
