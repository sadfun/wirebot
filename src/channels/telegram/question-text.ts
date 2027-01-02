/** How a question looks in Telegram: its text, and the buttons under it. */
import type { InlineKeyboardButton, InlineKeyboardMarkup } from "grammy/types";
import type { Question } from "../../core/channel.js";
import { truncate } from "../../shared/text.js";
import { closeCode } from "../markdown.js";
import {
  doneLabel,
  type OpenQuestion,
  type Press,
  pressValue,
  readPressValue,
  skipLabel,
  writtenHint,
} from "../questions.js";
import { escapeMarkdown, withoutImages } from "./markdown.js";

/** Telegram cuts a button's label to what the screen takes, about this much on a phone. */
const longestLabel = 30;
/** Buttons whose labels are all this short stand together in a row. */
const shortLabel = 12;
const buttonsPerRow = 3;

/** Begins what a question's button carries, within the 64 bytes Telegram gives it. */
const pressPrefix = "q:";

export function readPress(data: string): ReturnType<typeof readPressValue> {
  return data.startsWith(pressPrefix) ? readPressValue(data.slice(pressPrefix.length)) : undefined;
}

/** The question in Markdown, its options listed where their buttons cannot say it all. */
export function questionText(question: Question): string {
  // An image Telegram cannot fetch would refuse the whole message.
  const prompt = closeCode(withoutImages(question.prompt));
  return isListed(question) ? `${prompt}\n\n${optionList(question)}` : prompt;
}

/** That it may be answered in writing; in a group only a reply is sure to reach the bot. */
export function answerHint(question: Question, isGroup: boolean): string | undefined {
  return writtenHint(question, isGroup ? "reply to this message" : undefined);
}

function optionList({ options }: Question): string {
  const line = (text: string): string => escapeMarkdown(text.replaceAll(/\s+/gu, " ").trim());
  return options
    .map(({ label, description }, index) => {
      const name = `${index + 1}. **${line(label)}**`;
      return description === undefined ? name : `${name} — ${line(description)}`;
    })
    .join("\n");
}

function isListed({ options }: Question): boolean {
  return options.some(
    ({ label, description }) => description !== undefined || label.length > longestLabel,
  );
}

/** The buttons of a question as it now is: each has some, at least one to pass on it. */
export function questionButtons(
  { question, picked }: Pick<OpenQuestion<unknown>, "question" | "picked">,
  token: string,
): InlineKeyboardMarkup {
  const isNumbered = isListed(question);
  const options = question.options.map(({ label }, index): InlineKeyboardButton => {
    const isPicked = picked.has(index);
    const text = isNumbered ? `${index + 1}. ${label}` : label;
    return {
      text: truncate(isPicked ? `✓ ${text}` : text, 64),
      callback_data: pressPrefix + pressValue(token, index),
      ...(isPicked ? { style: "primary" as const } : {}),
    };
  });
  const isShort = question.options.every(({ label }) => label.length <= shortLabel);
  const button = (text: string, press: Press): InlineKeyboardButton => ({
    text,
    callback_data: pressPrefix + pressValue(token, press),
  });
  const rows = [
    ...inRows(options, isShort ? buttonsPerRow : 1),
    [
      ...(question.multiple === true ? [button(doneLabel, "done")] : []),
      ...(question.skippable === true ? [button(skipLabel, "skip")] : []),
    ],
  ].filter((row) => row.length > 0);
  return { inline_keyboard: rows };
}

function inRows<T>(items: readonly T[], size: number): T[][] {
  return items.length === 0 ? [] : [items.slice(0, size), ...inRows(items.slice(size), size)];
}
