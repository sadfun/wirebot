/** The parts of Slack's Block Kit that Wirebot draws with. */
import { truncate } from "../../shared/text.js";
import { labelLimit } from "./limits.js";

interface PlainText {
  readonly type: "plain_text";
  readonly text: string;
}

export interface Mrkdwn {
  readonly type: "mrkdwn";
  readonly text: string;
}

export interface SlackButton {
  readonly type: "button";
  readonly text: PlainText;
  readonly action_id: string;
  readonly value?: string;
  readonly url?: string;
  readonly style?: "primary";
  /** Everyone sees the button when absent. */
  readonly visible_to_user_ids?: readonly string[];
}

export interface SlackOption {
  readonly text: PlainText;
  readonly description?: PlainText;
  readonly value: string;
}

interface SlackSelect {
  readonly type: "static_select" | "multi_static_select";
  readonly action_id: string;
  readonly placeholder: PlainText;
  readonly options: readonly SlackOption[];
}

interface SlackCheckboxes {
  readonly type: "checkboxes";
  readonly action_id: string;
  readonly options: readonly SlackOption[];
  readonly visible_to_user_ids?: readonly string[];
}

export interface SlackSection {
  readonly type: "section";
  readonly text: Mrkdwn | PlainText;
  readonly accessory?: SlackButton;
  /** Show all of it, without "See more". */
  readonly expand?: boolean;
}

export type SlackBlock =
  | { readonly type: "markdown"; readonly text: string }
  | SlackSection
  | { readonly type: "context"; readonly elements: readonly Mrkdwn[] }
  | { readonly type: "actions"; readonly elements: readonly (SlackButton | SlackSelect)[] }
  | {
      readonly type: "input";
      readonly block_id: string;
      readonly label: PlainText;
      readonly optional: boolean;
      readonly element: SlackCheckboxes | SlackSelect;
    };

export function section(text: string): SlackSection {
  return { type: "section", text: { type: "mrkdwn", text }, expand: true };
}

/** A small grey line under a message. */
export function contextLine(text: string): SlackBlock {
  return { type: "context", elements: [{ type: "mrkdwn", text }] };
}

/** A label of a control: Slack refuses the whole message for one that is empty or too long. */
export function label(text: string): PlainText {
  const shown = text.replaceAll(/\s+/gu, " ").trim();
  return { type: "plain_text", text: shown.length === 0 ? "–" : truncate(shown, labelLimit) };
}

/** Rows of buttons: Slack takes at most 25 in an `actions` block, and five show in a row. */
export function buttonRows(buttons: readonly SlackButton[]): SlackBlock[] {
  const rows: SlackBlock[] = [];
  for (let start = 0; start < buttons.length; start += 5) {
    rows.push({ type: "actions", elements: buttons.slice(start, start + 5) });
  }
  return rows;
}
