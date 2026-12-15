/**
 * A messenger for the end-to-end suite: a connector that keeps every chat in
 * memory, so a test talks to Wirebot as a person does and reads what came back.
 */
import { setTimeout as sleep } from "node:timers/promises";
import type {
  ChoiceOption,
  InboundAttachment,
  InboundMessage,
  MessageHandler,
  MessageResponder,
  MessagingChannel,
  OpenedChat,
  OutboundMessage,
  OutboundStream,
  ProgressSnapshot,
  ProviderReference,
  SendOptions,
} from "../../src/core/channel.js";

export const channelName = "e2e";

/** Everything Wirebot did in answer to one message. */
export interface Exchange {
  /** Plain messages: command answers, sign-in links, notices. */
  readonly texts: { readonly text: string; readonly options?: SendOptions | undefined }[];
  /** Streamed replies, as completed. */
  readonly replies: string[];
  readonly failures: string[];
  readonly progress: ProgressSnapshot[];
  readonly reactions: string[];
  readonly choices: { readonly prompt: string; readonly options: readonly ChoiceOption[] }[];
}

/** Picks an answer to a choice the bot asks; "decline" declines. */
export type Chooser = (prompt: string, options: readonly ChoiceOption[]) => string;

/** Says yes once to whatever the agent asks permission for. */
export const allowOnce: Chooser = (_prompt, options) =>
  options.find((option) => /allow|approve|yes/iu.test(`${option.id} ${option.label}`))?.id ??
  "decline";

/** A message Wirebot posted as the bot, and where. */
export interface Published {
  readonly target: ProviderReference;
  readonly message: OutboundMessage;
  readonly at: number;
}

/** A chat Wirebot opened beside another, as a messenger's topic or thread, and what it showed there. */
export interface OpenedTestChat {
  readonly key: string;
  readonly title: string;
  readonly exchange: Exchange;
}

export class TestChannel implements MessagingChannel {
  public readonly name = channelName;
  public readonly published: Published[] = [];
  public readonly opened: OpenedTestChat[] = [];
  /** Whether a chat has room for chats beside it, as a Telegram chat with topics has. */
  public roomForChats = true;
  #handler: MessageHandler | undefined;

  public isAuthorized(): boolean {
    return true;
  }

  public isAuthorizedAdmin(): boolean {
    return true;
  }

  public async start(handler: MessageHandler): Promise<void> {
    this.#handler = handler;
  }

  public async publish(target: ProviderReference, message: OutboundMessage): Promise<void> {
    this.published.push({ target, message, at: Date.now() });
  }

  public async openChat(
    beside: ProviderReference,
    _owner: ProviderReference,
    title: string,
  ): Promise<OpenedChat | undefined> {
    if (!this.roomForChats) return undefined;
    const key = `${beside.id}/${this.opened.length + 1}`;
    const exchange = emptyExchange();
    this.opened.push({ key, title, exchange });
    return {
      key,
      title,
      target: { provider: channelName, resource: "destination", id: key },
      responder: recordingResponder(exchange, [], allowOnce),
    };
  }

  public async stop(): Promise<void> {}

  /**
   * A direct chat with Wirebot, named for the person in it; `busy` says
   * whether any agent still works on something shown.
   */
  public chat(key: string, busy: () => boolean, person = "Owner"): Chat {
    const handler = this.#handler;
    if (handler === undefined) throw new Error("Wirebot has not started the e2e channel.");
    return new Chat(handler, key, busy, person);
  }
}

let nextMessage = 0;

export class Chat {
  /** How the person answers the bot's choices: permission requests, pickers. */
  public chooser: Chooser = allowOnce;
  readonly #handler: MessageHandler;
  readonly #key: string;
  readonly #busy: () => boolean;
  readonly #person: string;

  public constructor(handler: MessageHandler, key: string, busy: () => boolean, person: string) {
    this.#handler = handler;
    this.#key = key;
    this.#busy = busy;
    this.#person = person;
  }

  /** Send a message and wait until Wirebot has answered it. */
  public async say(
    text: string,
    attachments: readonly InboundAttachment[] = [],
  ): Promise<Exchange> {
    const sent = this.send(text, attachments);
    await sent.done;
    return sent.exchange;
  }

  /**
   * Send a message; `exchange` fills in as Wirebot answers. The agent takes
   * a message in and works after, so it is answered once every reply it
   * opened has ended and no agent works on anything.
   */
  public send(
    text: string,
    attachments: readonly InboundAttachment[] = [],
  ): { readonly exchange: Exchange; readonly done: Promise<void> } {
    const exchange = emptyExchange();
    const streams: Promise<void>[] = [];
    const handled = this.#handler(this.message(text, attachments, exchange, streams));
    const done = handled.then(async () => {
      while (streams.length > 0 || this.#busy()) {
        await Promise.all(streams.splice(0));
        await sleep(100);
      }
    });
    return { exchange, done };
  }

  private message(
    text: string,
    attachments: readonly InboundAttachment[],
    exchange: Exchange,
    streams: Promise<void>[],
  ): InboundMessage {
    const command = /^\/(\w+)\s*(.*)$/su.exec(text);
    const id = `m${++nextMessage}`;
    return {
      id,
      address: {
        channel: channelName,
        key: this.#key,
        title: this.#person,
        isPrivate: true,
        isGuest: false,
        deliveryTarget: { provider: channelName, resource: "destination", id: this.#key },
      },
      sender: { id: this.#person.toLowerCase(), displayName: this.#person },
      text,
      ...(command === null
        ? {}
        : { command: { name: command[1] as string, args: (command[2] as string).trim() } }),
      attachments,
      isAdmin: true,
      react: async (reaction) => {
        exchange.reactions.push(reaction);
      },
      responder: recordingResponder(exchange, streams, (prompt, options) =>
        this.chooser(prompt, options),
      ),
    };
  }
}

function emptyExchange(): Exchange {
  return { texts: [], replies: [], failures: [], progress: [], reactions: [], choices: [] };
}

/** Records what Wirebot shows in a chat into its exchange, and answers its choices with `chooser`. */
function recordingResponder(
  exchange: Exchange,
  streams: Promise<void>[],
  chooser: Chooser,
): MessageResponder {
  return {
    sendText: async (sent, options) => {
      exchange.texts.push({ text: sent, options });
    },
    askChoice: async (prompt, options) => {
      exchange.choices.push({ prompt, options });
      return chooser(prompt, options);
    },
    createStream: () => {
      const stream = recordingStream(exchange);
      streams.push(stream.ended);
      return stream;
    },
  };
}

function recordingStream(exchange: Exchange): OutboundStream & { readonly ended: Promise<void> } {
  let end: () => void = () => {};
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  return {
    ended,
    start: async (initial) => {
      if (initial !== undefined) exchange.progress.push(initial);
    },
    setProgress: (progress) => {
      exchange.progress.push(progress);
    },
    appendFinal: () => {},
    complete: async (text) => {
      exchange.replies.push(text);
      end();
    },
    fail: async (message) => {
      exchange.failures.push(message);
      end();
    },
  };
}

/** Everything the person saw, as one text. */
export function seen(exchange: Exchange): string {
  return [...exchange.texts.map((entry) => entry.text), ...exchange.replies, ...exchange.failures]
    .join("\n")
    .trim();
}
