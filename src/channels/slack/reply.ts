/** Answering in Slack: a reply with its live progress, texts and questions, and answers to `/wirebot`. */
import type {
  ActionButton,
  LostFile,
  MessageResponder,
  OutboundAttachment,
  OutboundStream,
  Question,
  SendOptions,
} from "../../core/channel.js";
import type { Logger } from "../../shared/logger.js";
import { encodeCommandAction } from "../command-actions.js";
import { DraftReplyStream } from "../draft-stream.js";
import type { SlackApi, SlackBody, SlackPlace } from "./api.js";
import { buttonRows, label, section } from "./blocks.js";
import { escapeSlackEntities, mrkdwnParts } from "./format.js";
import { commandActionPrefix } from "./interaction.js";
import {
  cutToBytes,
  filesPerMessage,
  markdownLimit,
  sectionByteLimit,
  textByteLimit,
} from "./limits.js";
import { splitMarkdown } from "./markdown.js";
import { linkButton, SlackPoster } from "./post.js";
import type { SlackQuestions } from "./questions.js";

const webhookTimeoutMs = 10_000;
/** Slack asks for no more than one edit of a growing message in three seconds. */
const editIntervalMs = 3_000;

export interface ResponderOptions {
  readonly api: SlackApi;
  readonly questions: SlackQuestions;
  readonly place: SlackPlace;
  /** Whom the responder answers, and who alone may answer its questions. */
  readonly userId: string;
  readonly logger: Logger;
}

export class SlackResponder implements MessageResponder {
  protected readonly options: ResponderOptions;

  public constructor(options: ResponderOptions) {
    this.options = options;
  }

  public createStream(): OutboundStream {
    return new SlackReplyStream(this.options);
  }

  public async sendText(text: string, options?: SendOptions): Promise<void> {
    const { api, place, userId, logger } = this.options;
    logger.info("Slack reply", { chars: text.length });
    const button = options?.button;
    if (button !== undefined && options?.isPrivate === true) {
      await api.postEphemeral(place, userId, withButton(text, button));
      return;
    }
    await new SlackPoster(api, place, logger).say(
      text,
      button === undefined ? [] : [linkButton(button)],
    );
  }

  public async ask(
    question: Question,
    signal?: AbortSignal,
  ): Promise<readonly string[] | undefined> {
    const { questions, place, userId } = this.options;
    return await questions.ask(place, userId, question, signal);
  }
}

/**
 * Answers a button pressed in a thread. The press leaves no trace there, so
 * the first answer says whose it was.
 */
export class SlackPressResponder extends SlackResponder {
  #pressed: string | undefined;

  public constructor(options: ResponderOptions, pressed: string) {
    super(options);
    this.#pressed = pressed;
  }

  public override async sendText(text: string, options?: SendOptions): Promise<void> {
    const pressed = this.#pressed;
    this.#pressed = undefined;
    await super.sendText(pressed === undefined ? text : `${pressed} ${text}`, options);
  }
}

/**
 * Answers `/wirebot`. In a channel only the person who typed it sees the
 * answer, as with Slack's own commands. In a direct chat the answer is a
 * message, unless the chat is other people's: the bot cannot post there.
 */
export class SlackCommandResponder extends SlackResponder {
  readonly #responseUrl: string | undefined;
  readonly #isDirect: boolean;

  public constructor(
    options: ResponderOptions,
    command: Readonly<{ responseUrl: string | undefined; isDirect: boolean }>,
  ) {
    super(options);
    this.#responseUrl = command.responseUrl;
    this.#isDirect = command.isDirect;
  }

  public override async sendText(text: string, options?: SendOptions): Promise<void> {
    if (this.#isDirect && options?.isPrivate !== true) {
      try {
        await super.sendText(text, options);
        return;
      } catch (error) {
        if (this.#responseUrl === undefined) throw error;
      }
    }
    await this.tell(text, options);
  }

  /** Answer the one person. Slack takes such an answer for half an hour; later it is an ephemeral message. */
  public async tell(text: string, options?: SendOptions): Promise<void> {
    const { api, place, userId } = this.options;
    const button = options?.button;
    const parts = mrkdwnParts(text, sectionByteLimit);
    for (const [index, part] of parts.entries()) {
      const isLast = index === parts.length - 1;
      const body = button !== undefined && isLast ? withButton(part, button) : { text: part };
      if (await answeredAtUrl(this.#responseUrl, body)) continue;
      await api.postEphemeral(place, userId, body);
    }
  }
}

function withButton(text: string, button: ActionButton): SlackBody {
  return { text, blocks: [section(text), ...buttonRows([linkButton(button)])] };
}

async function answeredAtUrl(url: string | undefined, body: SlackBody): Promise<boolean> {
  if (url === undefined) return false;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ response_type: "ephemeral", ...body }),
      signal: AbortSignal.timeout(webhookTimeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

class SlackReplyStream extends DraftReplyStream {
  readonly #api: SlackApi;
  readonly #place: SlackPlace;
  readonly #poster: SlackPoster;

  public constructor({ api, place, logger }: Omit<ResponderOptions, "questions" | "userId">) {
    super(logger, "Slack", { text: markdownLimit, filesPerMessage, editIntervalMs });
    this.#api = api;
    this.#place = place;
    this.#poster = new SlackPoster(api, place, logger);
  }

  protected async postInitial(content: string): Promise<string> {
    return await this.#api.postMessage(this.#place, progressBody(content));
  }

  protected async post(
    content: string,
    files: readonly OutboundAttachment[],
  ): Promise<readonly LostFile[]> {
    return await this.#poster.post(content, files);
  }

  protected async update(messageTs: string, content: string): Promise<void> {
    await this.#api.updateMessage(this.#place.channel, messageTs, progressBody(content));
  }

  protected async remove(messageTs: string): Promise<void> {
    await this.#api.deleteMessage(this.#place.channel, messageTs);
  }

  // Escaping matters even in previews: `<command>` fragments would vanish and
  // `<!channel>` would ping everyone.
  protected renderProgress(block: string): string {
    return cutToBytes(escapeSlackEntities(block), sectionByteLimit);
  }

  protected renderFinal(text: string): string {
    return text;
  }

  protected override splitFinal(text: string, limit: number): readonly string[] {
    return splitMarkdown(text, limit);
  }
}

/** The work so far, with a button that stops it. */
function progressBody(content: string): SlackBody {
  return {
    text: cutToBytes(content, textByteLimit),
    blocks: [
      section(content),
      ...buttonRows([
        {
          type: "button",
          text: label("Stop"),
          action_id: `${commandActionPrefix}_stop`,
          value: encodeCommandAction("stop", ""),
        },
      ]),
    ],
  };
}
