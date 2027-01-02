/** The parts of Slack's Block Kit that Wirebot draws with. */
import type { Button, KnownBlock, PlainTextElement, SectionBlock } from "@slack/types";
import { truncate } from "../../shared/text.js";
import { labelLimit } from "./limits.js";

/** A paragraph, shown whole: without "See more". */
export function section(text: string): SectionBlock {
  return { type: "section", text: { type: "mrkdwn", text }, expand: true };
}

/** A small grey line under a message. */
export function contextLine(text: string): KnownBlock {
  return { type: "context", elements: [{ type: "mrkdwn", text }] };
}

/** A label of a control: Slack refuses the whole message for one that is empty or too long. */
export function label(text: string): PlainTextElement {
  const shown = text.replaceAll(/\s+/gu, " ").trim();
  return { type: "plain_text", text: shown.length === 0 ? "–" : truncate(shown, labelLimit) };
}

/** The button under a message, where it has one. */
export function buttonRow(button: Button | undefined): readonly KnownBlock[] {
  return button === undefined ? [] : [{ type: "actions", elements: [button] }];
}
