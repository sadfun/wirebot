/**
 * A messenger for the end-to-end suite: a connector that keeps every chat in
 * memory, so a test talks to Wirebot as a person does and reads what came back.
 */
import { setTimeout as sleep } from "node:timers/promises";
import type { Access } from "../../src/core/access.js";
import {
  type InboundAttachment,
  type InboundMessage,
  type Inbox,
  type MessageResponder,
  type MessagingChannel,
  type NamedChat,
  type OpenedChat,
  type OutboundAttachment,
  type OutboundMessage,
  type OutboundStream,
  type ProgressSnapshot,
  type ProviderReference,
  type Question,
  type SendOptions,
  WrittenAnswer,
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
  readonly questions: AskedQuestion[];
  /** The names of the files its replies carried. */
  readonly files: string[];
}

/** Something the person was asked, and what they answered once they did. */
export interface AskedQuestion extends Question {
  answer?: readonly string[] | { readonly written: string } | "withdrawn";
}

/** Picks the answer to a question the bot asks: ids of its options, or "write" to leave it to a message. */
export type Chooser = (question: Question) => readonly string[] | "write";

/** Says yes once to whatever the agent asks permission for, and takes the first option of anything else. */
export const allowOnce: Chooser = ({ options }) => {
  const allow = options.find(({ id, label }) => /allow|approve|yes/iu.test(`${id} ${label}`));
  const picked = allow ?? options[0];
  return picked === undefined ? "write" : [picked.id];
};

/** Picks the option whose label matches. */
export function pick(label: RegExp): Chooser {
  return ({ options }) => options.filter((option) => label.test(option.label)).map(({ id }) => id);
}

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
  /** Whoever writes here is the owner. */
  public readonly access = { isOwner: () => true } as unknown as Access;
  public readonly published: Published[] = [];
  public readonly opened: OpenedTestChat[] = [];
  /** What Wirebot wrote in chats without a message to answer, by the chat's key. */
  public readonly unasked = new Map<string, Exchange>();
  #inbox: Inbox | undefined;

  public letsIn(): boolean {
    return true;
  }

  public async start(inbox: Inbox): Promise<void> {
    this.#inbox = inbox;
  }

  public responder(target: ProviderReference): MessageResponder {
    return recordingResponder(this.exchangeIn(target.id), [], allowOnce);
  }

  /** What Wirebot wrote by itself in a chat, or answered in one it opened. */
  public exchangeIn(key: string): Exchange {
    const exchange = this.unasked.get(key) ?? emptyExchange();
    this.unasked.set(key, exchange);
    return exchange;
  }

  public async publish(target: ProviderReference, message: OutboundMessage): Promise<[]> {
    this.published.push({ target, message, at: Date.now() });
    return [];
  }

  /** A chat's key is its id here, as a messenger's API would name it. */
  public named(id: string): NamedChat {
    return { key: id, target: { provider: channelName, resource: "destination", id } };
  }

  /** As `named`: a chat's key is its id here; a hidden task's chat is none of the messenger's. */
  public idsOf(key: string): string | undefined {
    return key.startsWith("task:") ? undefined : `chat_id=${key}`;
  }

  public async openChat(
    beside: ProviderReference,
    _owner: ProviderReference,
    title: string,
  ): Promise<OpenedChat | undefined> {
    const key = `${beside.id}/${this.opened.length + 1}`;
    this.opened.push({ key, title, exchange: this.exchangeIn(key) });
    return { key, title, target: { provider: channelName, resource: "destination", id: key } };
  }

  public async stop(): Promise<void> {}

  /**
   * A direct chat with Wirebot, named for the person in it; `busy` says
   * whether any agent still works on something shown. A `group` holds others too.
   */
  public chat(key: string, busy: () => boolean, person = "Owner", group = false): Chat {
    return new Chat(() => this.inbox(), key, busy, person, group);
  }

  /** The Wirebot that runs now: a restarted one has an inbox of its own. */
  private inbox(): Inbox {
    if (this.#inbox === undefined) throw new Error("Wirebot has not started the e2e channel.");
    return this.#inbox;
  }
}

let nextMessage = 0;

export class Chat {
  /** How the person answers the bot's choices: permission requests, pickers. */
  public chooser: Chooser = allowOnce;
  readonly #inbox: () => Inbox;
  readonly #key: string;
  readonly #busy: () => boolean;
  readonly #person: string;
  readonly #group: boolean;

  public constructor(
    inbox: () => Inbox,
    key: string,
    busy: () => boolean,
    person: string,
    group: boolean,
  ) {
    this.#inbox = inbox;
    this.#key = key;
    this.#busy = busy;
    this.#person = person;
    this.#group = group;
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
    const message = this.message(text, attachments, exchange, streams);
    const handled = this.#inbox().take(this.#key, async () => message);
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
    return {
      address: this.address(),
      sender: { id: this.#person.toLowerCase(), displayName: this.#person },
      text,
      ...(command === null
        ? {}
        : { command: { name: command[1] as string, args: (command[2] as string).trim() } }),
      attachments,
      context: {
        "e2e.ids": `E2E ids of this message: chat=${this.#key}, message_id=m${++nextMessage}.`,
      },
      acknowledge: async () => {
        exchange.reactions.push("👀");
      },
      responder: recordingResponder(exchange, streams, (question) => this.chooser(question)),
    };
  }

  private address(): InboundMessage["address"] {
    return {
      channel: channelName,
      key: this.#key,
      title: this.#group ? this.#key : this.#person,
      isPrivate: !this.#group,
      isGuest: false,
      deliveryTarget: { provider: channelName, resource: "destination", id: this.#key },
    };
  }
}

function emptyExchange(): Exchange {
  return {
    texts: [],
    replies: [],
    failures: [],
    progress: [],
    reactions: [],
    questions: [],
    files: [],
  };
}

/** Records what Wirebot shows in a chat into its exchange, and answers its questions with `chooser`. */
function recordingResponder(
  exchange: Exchange,
  streams: Promise<void>[],
  chooser: Chooser,
): MessageResponder {
  return {
    sendText: async (sent, options) => {
      exchange.texts.push({ text: sent, options });
    },
    ask: async (question, signal) => {
      const asked: AskedQuestion = { ...question };
      exchange.questions.push(asked);
      question.shown?.();
      const answer = chooser(question);
      if (answer !== "write") {
        asked.answer = answer;
        return answer;
      }
      await aborted(signal);
      const reason: unknown = signal?.reason;
      asked.answer = reason instanceof WrittenAnswer ? { written: reason.text } : "withdrawn";
      return undefined;
    },
    createStream: () => {
      const stream = recordingStream(exchange);
      streams.push(stream.ended);
      return stream;
    },
  };
}

async function aborted(signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted === true) return;
  await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
}

/** Wirebot's word for a turn that broke off, which stands in the reply's place. */
const isFailure = /^\S+ error: |goes on once it runs again\.$/u;

function recordingStream(exchange: Exchange): OutboundStream & { readonly ended: Promise<void> } {
  let end: () => void = () => {};
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  return {
    ended,
    show: (progress) => {
      exchange.progress.push(progress);
    },
    complete: async (text, attachments: readonly OutboundAttachment[] = []) => {
      if (isFailure.test(text)) exchange.failures.push(text);
      else if (text.length > 0 || attachments.length > 0) exchange.replies.push(text);
      exchange.files.push(...attachments.map((file) => file.filename));
      end();
      return [];
    },
  };
}

/** Everything the person saw, as one text. */
export function seen(exchange: Exchange): string {
  return [...exchange.texts.map((entry) => entry.text), ...exchange.replies, ...exchange.failures]
    .join("\n")
    .trim();
}
