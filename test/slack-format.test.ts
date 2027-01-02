import { describe, expect, test } from "bun:test";
import { escapeForMarkdownBlock, markdownToMrkdwn } from "../src/channels/slack/format.js";

describe("an agent's Markdown in Slack", () => {
  test.each([
    ["**bold** and *italics*, ***both***", "*bold* and _italics_, *_both_*"],
    ["# A **heading** #", "*A heading*"],
    [
      "[a|b](https://example.com) and [c](src/c.ts)",
      "<https://example.com|a/b> and c (`src/c.ts`)",
    ],
    ["* one\n  - two", "• one\n  • two"],
    ["> quoted <b> & `a < b`", "> quoted &lt;b&gt; &amp; `a &lt; b`"],
    ["```ts\n~~~\nconst a = **b** < c;\n```\n*x*", "```ts\n~~~\nconst a = **b** &lt; c;\n```\n_x_"],
    ["| a | long |\n| - | - |\n| 1 | <2> |", "```\na  long\n1  &lt;2&gt;\n```"],
  ])("reads %j as mrkdwn", (markdown, mrkdwn) => {
    expect(markdownToMrkdwn(markdown)).toBe(mrkdwn);
  });

  test("calls nobody, and shows code as it stands", () => {
    expect(
      escapeForMarkdownBlock("<!channel> `a < b`\n```\na < b\n> ```\na < b\n```\n<!here>"),
    ).toBe("&lt;!channel> `a < b`\n```\na < b\n> ```\na < b\n```\n&lt;!here>");
  });
});
