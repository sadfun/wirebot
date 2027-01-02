import { describe, expect, test } from "bun:test";
import { splitMarkdown } from "../src/channels/markdown.js";

describe("cutting Markdown to a message's size", () => {
  test("leaves what fits as it is, and nothing of an empty text", () => {
    expect(splitMarkdown("One\n\nTwo", 100)).toEqual(["One\n\nTwo"]);
    expect(splitMarkdown("", 100)).toEqual([]);
  });

  test("cuts between paragraphs where it can", () => {
    expect(splitMarkdown("First one.\n\nSecond one.\n\nThird.", 24)).toEqual([
      "First one.\n\nSecond one.",
      "Third.",
    ]);
  });

  test("closes a code block and opens it again, in a quote too", () => {
    expect(splitMarkdown("```ts\nconst a = 1;\nconst b = 2;\n```", 28)).toEqual([
      "```ts\nconst a = 1;\n```",
      "```ts\nconst b = 2;\n```",
    ]);
    expect(splitMarkdown("> ```\n> first line\n> second line\n> ```", 30)).toEqual([
      "> ```\n> first line\n> ```",
      "> ```\n> second line\n> ```",
    ]);
  });

  test("repeats no code block that ended with its quote, or whose end is unclear", () => {
    expect(splitMarkdown("> ```\n> ls\nFirst words.\n\nMore of them.", 25)).toEqual([
      "> ```\n> ls\nFirst words.",
      "More of them.",
    ]);
    expect(splitMarkdown("```\nls\n``` lists it.\n\nMore of them.", 25)).toEqual([
      "```\nls\n``` lists it.",
      "More of them.",
    ]);
  });

  test("repeats a table's head", () => {
    const head = "| a | b |\n| - | - |";
    expect(splitMarkdown(`${head}\n| 1 | 2 |\n| 3 | 4 |\n| 5 | 6 |`, 42)).toEqual([
      `${head}\n| 1 | 2 |\n| 3 | 4 |`,
      `${head}\n| 5 | 6 |`,
    ]);
  });

  test("cuts a long line at a space, and no character in two", () => {
    expect(splitMarkdown("one two three four", 10)).toEqual(["one two", "three four"]);
    expect(splitMarkdown("😀😀😀", 3)).toEqual(["😀", "😀", "😀"]);
  });
});
