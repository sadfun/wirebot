/**
 * Posting in one place of Slack. A message is one: its words, the buttons
 * under them and its files. An agent's words go as a markdown block, which
 * Slack draws with its headings and tables, or, when it refuses that, as
 * plain mrkdwn.
 */
import type {
  ActionButton,
  LostFile,
  OutboundAttachment,
  OutboundMessage,
} from "../../core/channel.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { encodeCommandAction } from "../command-actions.js";
import { splitMarkdown } from "../markdown.js";
import { postReply } from "../post-reply.js";
import { isFormRefused, type SlackApi, type SlackBody, type SlackPlace } from "./api.js";
import { buttonRows, label, type SlackBlock, type SlackButton, section } from "./blocks.js";
import { escapeSlackEntities, markdownToMrkdwn, mrkdwnParts } from "./format.js";
import { commandActionPrefix, linkAction } from "./interaction.js";
import {
  cutToBytes,
  filesPerMessage,
  markdownLimit,
  sectionByteLimit,
  splitToBytes,
  textByteLimit,
} from "./limits.js";
import { escapeForMarkdownBlock } from "./markdown.js";
import {
  attachFiles,
  discard,
  failureText,
  type Uploads,
  uploadPrivately,
} from "./outbound-files.js";

/** A message, with a note under its words when there is one. */
type Body = (note: string) => SlackBody;

/** A message that stands in the chat. */
interface Posted {
  readonly ts: string;
  readonly body: Body;
}

export class SlackPoster {
  readonly #api: SlackApi;
  readonly #place: SlackPlace;
  readonly #logger: Logger;

  public constructor(api: SlackApi, place: SlackPlace, logger: Logger) {
    this.#api = api;
    this.#place = place;
    this.#logger = logger;
  }

  /**
   * Post an agent's words with their files. It rejects when nothing was
   * posted, and resolves with the files that did not go, which the message names.
   */
  public async post(
    markdown: string,
    files: readonly OutboundAttachment[],
    buttons: readonly SlackButton[] = [],
  ): Promise<readonly LostFile[]> {
    const uploading = uploadPrivately(this.#api, files, this.#logger);
    if (markdown.length > 0) {
      // The words do not wait for the files: a slow one holds them up no more than a lost one.
      return await this.postWith(uploading, async () => await this.postMarkdown(markdown, buttons));
    }
    const { uploaded, failures } = await uploading;
    if (uploaded.length === 0) {
      await this.postText(escapeSlackEntities(failureText(failures)), buttons);
      return failures;
    }
    return await this.postWith(
      uploading,
      async () => await this.postBody(filesBody(uploaded, buttons)),
    );
  }

  /** Post the bot's own words, as they read in mrkdwn, with buttons under their end. */
  public async say(markdown: string, buttons: readonly SlackButton[] = []): Promise<void> {
    const parts = mrkdwnParts(markdown, sectionByteLimit);
    for (const [index, part] of parts.entries()) {
      await this.postText(part, index === parts.length - 1 ? buttons : []);
    }
  }

  /** Post a message and put its files on it; resolves with those it lacks. When it does not go, neither do they. */
  private async postWith(
    uploading: Promise<Uploads>,
    post: () => Promise<Posted>,
  ): Promise<readonly LostFile[]> {
    let posted: Posted;
    try {
      posted = await post();
    } catch (error) {
      await discard(this.#api, (await uploading).uploaded, this.#logger);
      throw error;
    }
    const { uploaded, failures } = await uploading;
    const outcome = await attachFiles(
      this.#api,
      { place: this.#place, ts: posted.ts, body: posted.body("") },
      uploaded,
      this.#logger,
    );
    const lost = [...failures, ...outcome.failures];
    await this.nameLost(posted, outcome.attached, lost);
    return lost;
  }

  /** Say in a message which files it lacks, or after it when it takes no more words. */
  private async nameLost(
    { ts, body }: Posted,
    attached: readonly string[],
    lost: readonly LostFile[],
  ): Promise<void> {
    if (lost.length === 0) return;
    const note = failureText(lost);
    const files = attached.length === 0 ? undefined : attached;
    try {
      await this.#api.updateMessage(this.#place.channel, ts, body(note), files);
    } catch (error) {
      this.#logger.info("Slack did not take the note on the missing files into the message", {
        error: errorMessage(error),
      });
      await this.postText(escapeSlackEntities(note), []).catch((refused: unknown) => {
        this.#logger.warn("The missing files could not be named in the chat", {
          error: errorMessage(refused),
        });
      });
    }
  }

  private async postMarkdown(markdown: string, buttons: readonly SlackButton[]): Promise<Posted> {
    try {
      return await this.postBody(markdownBody(markdown, buttons));
    } catch (error) {
      if (!isFormRefused(error)) throw error;
      this.#logger.info("Slack refused a markdown block; posting it as text", {
        error: errorMessage(error),
      });
    }
    return await this.postAsText(markdown, buttons);
  }

  /** What Slack would not take as one block, as a few plain messages; the last one is the reply's end. */
  private async postAsText(markdown: string, buttons: readonly SlackButton[]): Promise<Posted> {
    const parts = mrkdwnParts(markdown, sectionByteLimit);
    let next = 0;
    let end: Posted | undefined;
    await postReply(
      { texts: parts, files: [] },
      {
        filesPerMessage,
        post: async (part) => {
          next += 1;
          end = await this.postText(part, next === parts.length ? buttons : []);
          return [];
        },
        logger: this.#logger,
      },
    );
    if (end === undefined) throw new Error("Slack took no part of the text");
    return end;
  }

  /** Post mrkdwn. When Slack refuses its buttons, they go as links: the words must arrive. */
  private async postText(text: string, buttons: readonly SlackButton[]): Promise<Posted> {
    try {
      return await this.postBody(textBody(text, buttons));
    } catch (error) {
      if (buttons.length === 0 || !isFormRefused(error)) throw error;
      const links = buttons.flatMap(({ url, text: name }) =>
        url === undefined
          ? []
          : [`<${escapeSlackEntities(url)}|${escapeSlackEntities(name.text)}>`],
      );
      return await this.postBody(textBody([text, ...links].join("\n"), []));
    }
  }

  private async postBody(body: Body): Promise<Posted> {
    return { ts: await this.#api.postMessage(this.#place, body("")), body };
  }
}

/**
 * Post a message nobody asked for in the chat, such as a scheduled run's. It
 * rejects when none of it was posted, for the one who sent it to know, and
 * resolves with the files that did not go.
 */
export async function publishSlackMessage(
  api: SlackApi,
  place: SlackPlace,
  message: OutboundMessage,
  logger: Logger,
): Promise<readonly LostFile[]> {
  const poster = new SlackPoster(api, place, logger);
  const texts = splitMarkdown(message.text, markdownLimit);
  const end = texts.at(-1) ?? "";
  let buttons = commandButtons(message, logger);
  let delivered = false;
  let failure: unknown;
  const lost = await postReply(
    { texts, files: message.attachments ?? [] },
    {
      filesPerMessage,
      post: async (text, files) => {
        const atEnd = text === end;
        try {
          const lacks = await poster.post(text, files, atEnd ? buttons : []);
          delivered = true;
          if (atEnd) buttons = [];
          return lacks;
        } catch (error) {
          failure ??= error;
          throw error;
        }
      },
      logger,
    },
  );
  if (!delivered && failure !== undefined) throw failure;
  return lost;
}

/** The button of a text that opens a page. */
export function linkButton(button: ActionButton): SlackButton {
  return {
    type: "button",
    text: label(button.label),
    action_id: linkAction,
    url: button.url,
  };
}

function commandButtons(message: OutboundMessage, logger: Logger): readonly SlackButton[] {
  return (message.actions ?? []).flatMap(({ label: name, command }, index) => {
    // One unencodable action must not take down the whole delivery.
    try {
      return [
        {
          type: "button",
          text: label(name),
          action_id: `${commandActionPrefix}_${index}`,
          value: encodeSlackCommandValue(command.name, command.args),
        },
      ];
    } catch (error) {
      logger.warn("Dropped a Slack command action", {
        command: command.name,
        error: errorMessage(error),
      });
      return [];
    }
  });
}

function encodeSlackCommandValue(name: string, args: string): string {
  const value = encodeCommandAction(name, args);
  if (Buffer.byteLength(value, "utf8") > 2_000) {
    throw new Error("Provider command action exceeds Slack's button value limit");
  }
  return value;
}

/** Slack notifies, and tells who is mentioned, by `text`, so nothing in it may read as a tag. */
function markdownBody(markdown: string, buttons: readonly SlackButton[]): Body {
  return (note) => {
    const text = joined(markdown, note, "\n\n");
    return {
      text: cutToBytes(markdownToMrkdwn(text), textByteLimit),
      blocks: [{ type: "markdown", text: escapeForMarkdownBlock(text) }, ...buttonRows(buttons)],
    };
  };
}

function textBody(text: string, buttons: readonly SlackButton[]): Body {
  return (note) => {
    const whole = joined(text, escapeSlackEntities(note), "\n");
    return buttons.length === 0
      ? { text: whole }
      : {
          text: whole,
          blocks: [...splitToBytes(whole, sectionByteLimit).map(section), ...buttonRows(buttons)],
        };
  };
}

/** A message that is its files alone still needs words, for notifications: their names, as they are. */
function filesBody(
  files: readonly Readonly<{ filename: string }>[],
  buttons: readonly SlackButton[],
): Body {
  return (note) => {
    const names = files.map((file) => file.filename).join(", ");
    const text = joined(names, note, "\n");
    const shown: SlackBlock = {
      type: "section",
      text: { type: "plain_text", text: cutToBytes(text, sectionByteLimit) },
    };
    return {
      text: cutToBytes(escapeSlackEntities(text), textByteLimit),
      blocks: [shown, ...buttonRows(buttons)],
    };
  };
}

function joined(text: string, note: string, separator: string): string {
  return [text, note].filter((part) => part.length > 0).join(separator);
}
