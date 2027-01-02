/**
 * How a question looks in Slack. A few short options are buttons in a row,
 * others stand one under another with what they mean, and more than ten are a
 * menu. A question with several answers has boxes to tick, and Done.
 */
import type { Question } from "../../core/channel.js";
import { doneLabel, skipLabel, writtenHint } from "../questions.js";
import type { SlackBody } from "./api.js";
import {
  contextLine,
  label,
  type SlackBlock,
  type SlackButton,
  type SlackOption,
  type SlackSection,
  section,
} from "./blocks.js";
import { escapeSlackEntities, markdownToMrkdwn, mrkdwnParts } from "./format.js";
import { cutToBytes, labelLimit, sectionByteLimit, splitToBytes, textByteLimit } from "./limits.js";

/** What a press answers: an option by its index, those ticked, or nothing. */
type Press = number | "done" | "skip";

const actionPrefix = "wirebot_answer";
/** The settings that older versions drew in a chat, of which buttons may still stand there. */
const settingsPrefix = "wirebot_cfg";
/** Slack takes 50 blocks in a message; a prompt leaves room for its options. */
const mostTextSections = 8;
const mostButtons = 5;
/** About as much as a phone shows of a button's words. */
const shortLabel = 30;
/** As many as Slack takes in a set of checkboxes. */
const mostInSight = 10;
const mostInMenu = 100;

export function isQuestionAction(actionId: string): boolean {
  return actionId.startsWith(actionPrefix) || actionId.startsWith(settingsPrefix);
}

export function parsePress(value: string): Readonly<{ token: string; press: Press }> | undefined {
  const [, token, press] = /^([0-9a-f]{16}):(done|skip|\d+)$/u.exec(value) ?? [];
  if (token === undefined || press === undefined) return undefined;
  return { token, press: press === "done" || press === "skip" ? press : Number(press) };
}

/**
 * A question with its controls. `onlyFor` hides the buttons from everyone but
 * the person asked, in a chat that has others.
 */
export function openQuestion(
  question: Question,
  token: string,
  onlyFor: string | undefined,
): SlackBody {
  const { prompt, options, multiple = false, skippable = false } = question;
  const layout = layoutOf(question);
  const visibility = onlyFor === undefined ? {} : { visible_to_user_ids: [onlyFor] };
  const button = (text: string, press: Press): SlackButton => ({
    type: "button",
    text: label(text),
    action_id: `${actionPrefix}_${press}`,
    value: `${token}:${press}`,
    ...visibility,
  });
  const buttons = [
    ...(layout === "row" ? options.map((option, index) => button(option.label, index)) : []),
    ...(multiple ? [{ ...button(doneLabel, "done"), style: "primary" as const }] : []),
    ...(skippable ? [button(skipLabel, "skip")] : []),
  ];
  const hint = writtenHint(question);
  return {
    text: notificationText(prompt),
    blocks: [
      ...sections(mrkdwnParts(prompt, sectionByteLimit)),
      ...optionSections(question).map(
        (option, index): SlackBlock =>
          layout === "lines" ? { ...option, accessory: button("Choose", index) } : option,
      ),
      ...(layout === "list" ? lists(question, token, visibility) : []),
      ...(buttons.length === 0 ? [] : [{ type: "actions" as const, elements: buttons }]),
      ...(hint === undefined ? [] : [contextLine(hint)]),
    ],
  };
}

/** The question without its controls, and what became of it. */
export function closedQuestion(question: Question, outcome: string): SlackBody {
  return {
    text: notificationText(question.prompt),
    blocks: [
      ...sections(mrkdwnParts(question.prompt, sectionByteLimit)),
      ...optionSections(question),
      contextLine(escapeSlackEntities(outcome)),
    ],
  };
}

/** The same of a question nobody remembers: what its message shows is all there is of it. */
export function closedMessage(
  message: Readonly<{ text?: string; blocks?: readonly unknown[] }>,
  outcome: string,
): SlackBody {
  const words = ((message.blocks ?? []) as readonly SlackBlock[]).flatMap((block) => {
    if (block.type !== "section") return [];
    const { accessory: _button, ...text } = block;
    return [text];
  });
  return {
    text: message.text ?? "",
    blocks: [...words, contextLine(escapeSlackEntities(outcome))],
  };
}

/** The options are buttons in a `row`, `lines` with a button each, or a `list` in one control. */
function layoutOf({ options, multiple = false }: Question): "row" | "lines" | "list" {
  if (multiple || options.length > mostInSight) return "list";
  const brief = options.every(
    (option) => option.description === undefined && option.label.length <= shortLabel,
  );
  return brief && options.length <= mostButtons ? "row" : "lines";
}

/** The options as the message says them, where its controls alone would not. */
function optionSections(question: Question): readonly SlackSection[] {
  const { options } = question;
  switch (layoutOf(question)) {
    case "row":
      return [];
    case "lines":
      return options.map(({ label: name, description = "" }) =>
        section(
          cutToBytes(
            `*${escapeSlackEntities(name)}*\n${escapeSlackEntities(description)}`.trimEnd(),
            sectionByteLimit,
          ),
        ),
      );
    case "list": {
      if (fitControls(question)) return [];
      const lines = options.map(({ label: name, description }, index) =>
        [`${index + 1}. ${name}`, description].filter(Boolean).join(": "),
      );
      return sections(splitToBytes(escapeSlackEntities(lines.join("\n")), sectionByteLimit));
    }
  }
}

/** Controls that hold the options: picking in a menu answers, what is ticked waits for Done. */
function lists(
  question: Question,
  token: string,
  visibility: Readonly<{ visible_to_user_ids?: readonly string[] }>,
): readonly SlackBlock[] {
  const numbered = !fitControls(question);
  const options = question.options.map(
    ({ label: name, description = "" }, index): SlackOption => ({
      text: label(numbered ? `${index + 1}. ${name}` : name),
      ...(numbered || description.trim().length === 0 ? {} : { description: label(description) }),
      value: `${token}:${index}`,
    }),
  );
  const pages = Array.from({ length: Math.ceil(options.length / mostInMenu) }, (_, page) =>
    options.slice(page * mostInMenu, (page + 1) * mostInMenu),
  );
  return pages.map((page, index): SlackBlock => {
    const action = `${actionPrefix}_list_${index}`;
    if (question.multiple !== true) {
      const placeholder = label("Choose one");
      return {
        type: "actions",
        elements: [{ type: "static_select", action_id: action, placeholder, options: page }],
      };
    }
    const anyOf = label("Choose any");
    return {
      type: "input",
      block_id: `${token}:${index}`,
      label: anyOf,
      optional: true,
      element:
        options.length <= mostInSight
          ? { type: "checkboxes", action_id: action, options: page, ...visibility }
          : { type: "multi_static_select", action_id: action, placeholder: anyOf, options: page },
    };
  });
}

/** Whether a control shows every option in full; otherwise the message lists them by number. */
function fitControls({ options }: Question): boolean {
  return options.every(
    ({ label: name, description = "" }) =>
      name.length <= labelLimit && description.length <= labelLimit,
  );
}

function sections(parts: readonly string[]): readonly SlackSection[] {
  const cut = parts.length > mostTextSections ? ["…"] : [];
  return [...parts.slice(0, mostTextSections), ...cut].map(section);
}

function notificationText(prompt: string): string {
  return cutToBytes(markdownToMrkdwn(prompt), textByteLimit);
}
