/**
 * Posting in one place of Slack. A message is one: its words, the buttons
 * under them and its files. An agent's words go as a markdown block, which
 * Slack draws with its headings and tables, or, when it refuses that, as
 * plain mrkdwn.
 */
import type {
  ActionButton,
  LostFile,
  MessageCommandAction,
  OutboundAttachment,
} from "../../core/channel.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { encodeCommandAction } from "../command-actions.js";
import { answerPauses, patiently } from "../patience.js";
import { postReply } from "../post-reply.js";
import { isFormRefused, isRefusal, type SlackApi, type SlackBody, type SlackPlace } from "./api.js";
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
import { attachFiles, discard, type Uploads, uploadPrivately } from "./outbound-files.js";

/** A message that stands in the chat. */
interface Posted {
  readonly ts: string;
  readonly body: SlackBody;
}

export class SlackPoster {
  readonly #api: SlackApi;
  readonly #place: SlackPlace;
  readonly #logger: Logger;
  readonly #pauses = answerPauses();

  public constructor(api: SlackApi, place: SlackPlace, logger: Logger) {
    this.#api = api;
    this.#place = place;
    this.#logger = logger;
  }

  /**
   * Post an agent's words with their files, and buttons under their end. It
   * rejects when nothing was posted, and resolves with the files that did not go.
   */
  public async post(
    markdown: string,
    files: readonly OutboundAttachment[] = [],
    buttons: readonly SlackButton[] = [],
  ): Promise<readonly LostFile[]> {
    return await postReply(
      { text: markdown, files },
      {
        textLimit: markdownLimit,
        filesPerMessage,
        post: async (part, attached, isEnd) =>
          await this.postPart(part, attached, isEnd ? buttons : []),
        logger: this.#logger,
      },
    );
  }

  /** Post mrkdwn in as many messages as it takes, with buttons under the last, which it resolves with. */
  public async say(markdown: string, buttons: readonly SlackButton[] = []): Promise<Posted> {
    const parts = mrkdwnParts(markdown, sectionByteLimit);
    for (const part of parts.slice(0, -1)) await this.postText(part, []);
    return await this.postText(parts.at(-1) ?? "", buttons);
  }

  private async postPart(
    markdown: string,
    files: readonly OutboundAttachment[],
    buttons: readonly SlackButton[],
  ): Promise<readonly LostFile[]> {
    const uploading = uploadPrivately(this.#api, files, this.#logger);
    if (markdown.length > 0) {
      // The words do not wait for the files: a slow one holds them up no more than a lost one.
      return await this.postWith(uploading, async () => await this.postMarkdown(markdown, buttons));
    }
    const { uploaded, failures } = await uploading;
    if (uploaded.length === 0) return failures;
    return await this.postWith(
      uploading,
      async () => await this.postBody(filesBody(uploaded, buttons)),
    );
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
    const message = { place: this.#place, ...posted };
    return [...failures, ...(await attachFiles(this.#api, message, uploaded, this.#logger))];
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
    return await this.say(markdown, buttons);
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

  private async postBody(body: SlackBody): Promise<Posted> {
    const ts = await patiently(
      async () => await this.#api.postMessage(this.#place, body),
      (error) => !isRefusal(error),
      this.#pauses,
    );
    return { ts, body };
  }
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

/** A button that runs a command where it stands. */
export function commandButton({ label: name, command }: MessageCommandAction): SlackButton {
  return {
    type: "button",
    text: label(name),
    action_id: `${commandActionPrefix}_${command.name}`,
    value: encodeCommandAction(command),
  };
}

/** Slack notifies, and tells who is mentioned, by `text`, so nothing in it may read as a tag. */
function markdownBody(markdown: string, buttons: readonly SlackButton[]): SlackBody {
  return {
    text: cutToBytes(markdownToMrkdwn(markdown), textByteLimit),
    blocks: [{ type: "markdown", text: escapeForMarkdownBlock(markdown) }, ...buttonRows(buttons)],
  };
}

function textBody(text: string, buttons: readonly SlackButton[]): SlackBody {
  if (buttons.length === 0) return { text };
  const sections = splitToBytes(text, sectionByteLimit).map(section);
  return { text, blocks: [...sections, ...buttonRows(buttons)] };
}

/** A message that is its files alone still needs words, for notifications: their names, as they are. */
function filesBody(
  files: readonly Readonly<{ filename: string }>[],
  buttons: readonly SlackButton[],
): SlackBody {
  const names = files.map((file) => file.filename).join(", ");
  const shown: SlackBlock = {
    type: "section",
    text: { type: "plain_text", text: cutToBytes(names, sectionByteLimit) },
  };
  return {
    text: cutToBytes(escapeSlackEntities(names), textByteLimit),
    blocks: [shown, ...buttonRows(buttons)],
  };
}
