/**
 * Posting in one place of Slack. A message is one: its words, the buttons
 * under them and its files. An agent's words go as a markdown block, which
 * Slack draws with its headings and tables, or, when it refuses that, as
 * plain mrkdwn.
 */
import type { Button, KnownBlock } from "@slack/types";
import type {
  ActionButton,
  LostFile,
  MessageCommandAction,
  OutboundAttachment,
} from "../../core/channel.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { encodeCommandAction } from "../command-actions.js";
import { splitMarkdown } from "../markdown.js";
import { Patience } from "../patience.js";
import { postReply } from "../post-reply.js";
import { isAway, isFormRefused, type SlackApi, type SlackBody, type SlackPlace } from "./api.js";
import { buttonRow, label, section } from "./blocks.js";
import {
  escapeForMarkdownBlock,
  escapeSlackEntities,
  markdownToMrkdwn,
  mrkdwnParts,
} from "./format.js";
import { commandActionPrefix, linkAction } from "./interaction.js";
import {
  cutToBytes,
  filesPerMessage,
  markdownLimit,
  sectionByteLimit,
  splitToBytes,
  textByteLimit,
} from "./limits.js";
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
  readonly #patience = new Patience();

  public constructor(api: SlackApi, place: SlackPlace, logger: Logger) {
    this.#api = api;
    this.#place = place;
    this.#logger = logger;
  }

  /**
   * Post an agent's words with their files, and a button under their end. It
   * rejects when nothing was posted, and resolves with the files that did not go.
   */
  public async post(
    markdown: string,
    files: readonly OutboundAttachment[] = [],
    button?: Button,
  ): Promise<readonly LostFile[]> {
    return await postReply(
      { texts: splitMarkdown(markdown, markdownLimit), files },
      {
        filesPerMessage,
        post: async (part, attached, isEnd) =>
          await this.postPart(part, attached, isEnd ? button : undefined),
        logger: this.#logger,
      },
    );
  }

  /** Post mrkdwn in as many messages as it takes, with a button under its end: the message it resolves with. */
  public async say(markdown: string, button?: Button): Promise<Posted> {
    let end: Posted | undefined;
    await postReply(
      { texts: mrkdwnParts(markdown, sectionByteLimit), files: [] },
      {
        filesPerMessage,
        post: async (part, _files, isEnd) => {
          const posted = await this.postText(part, isEnd ? button : undefined);
          if (isEnd || end === undefined) end = posted;
          return [];
        },
        logger: this.#logger,
      },
    );
    if (end === undefined) throw new Error("There was nothing to say");
    return end;
  }

  private async postPart(
    markdown: string,
    files: readonly OutboundAttachment[],
    button: Button | undefined,
  ): Promise<readonly LostFile[]> {
    const uploading = uploadPrivately(this.#api, files, this.#logger);
    if (markdown.length > 0) {
      // The words do not wait for the files: a slow one holds them up no more than a lost one.
      return await this.postWith(uploading, async () => await this.postMarkdown(markdown, button));
    }
    const { uploaded, failures } = await uploading;
    if (uploaded.length === 0) return failures;
    return await this.postWith(
      uploading,
      async () => await this.postBody(filesBody(uploaded, button)),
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

  private async postMarkdown(markdown: string, button: Button | undefined): Promise<Posted> {
    try {
      return await this.postBody(markdownBody(markdown, button));
    } catch (error) {
      if (!isFormRefused(error)) throw error;
      this.#logger.info("Slack refused a markdown block; posting it as text", {
        error: errorMessage(error),
      });
    }
    return await this.say(markdown, button);
  }

  /** Post mrkdwn. When Slack refuses its button, that goes as a link: the words must arrive. */
  private async postText(text: string, button?: Button): Promise<Posted> {
    try {
      return await this.postBody(textBody(text, button));
    } catch (error) {
      if (button === undefined || !isFormRefused(error)) throw error;
      const { url, text: name } = button;
      const link =
        url === undefined
          ? ""
          : `\n<${escapeSlackEntities(url)}|${escapeSlackEntities(name.text)}>`;
      return await this.postBody(textBody(text + link));
    }
  }

  private async postBody(body: SlackBody): Promise<Posted> {
    const post = async (): Promise<string> => await this.#api.postMessage(this.#place, body);
    const ts = await this.#patience.post(post, isAway, this.#api.ping);
    return { ts, body };
  }
}

/** The button of a text that opens a page. */
export function linkButton(button: ActionButton): Button {
  return {
    type: "button",
    text: label(button.label),
    action_id: linkAction,
    url: button.url,
  };
}

/** A button that runs a command where it stands. */
export function commandButton({ label: name, command }: MessageCommandAction): Button {
  return {
    type: "button",
    text: label(name),
    action_id: `${commandActionPrefix}_${command.name}`,
    value: encodeCommandAction(command),
  };
}

/** Slack notifies, and tells who is mentioned, by `text`, so nothing in it may read as a tag. */
function markdownBody(markdown: string, button: Button | undefined): SlackBody {
  return {
    text: cutToBytes(markdownToMrkdwn(markdown), textByteLimit),
    blocks: [{ type: "markdown", text: escapeForMarkdownBlock(markdown) }, ...buttonRow(button)],
  };
}

function textBody(text: string, button?: Button): SlackBody {
  if (button === undefined) return { text };
  const sections = splitToBytes(text, sectionByteLimit).map(section);
  return { text, blocks: [...sections, ...buttonRow(button)] };
}

/** A message that is its files alone still needs words, for notifications: their names, as they are. */
function filesBody(
  files: readonly Readonly<{ filename: string }>[],
  button: Button | undefined,
): SlackBody {
  const names = files.map((file) => file.filename).join(", ");
  const shown: KnownBlock = {
    type: "section",
    text: { type: "plain_text", text: cutToBytes(names, sectionByteLimit) },
  };
  return {
    text: cutToBytes(escapeSlackEntities(names), textByteLimit),
    blocks: [shown, ...buttonRow(button)],
  };
}
