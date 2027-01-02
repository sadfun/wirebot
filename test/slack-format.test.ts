import { describe, expect, setSystemTime, test } from "bun:test";
import type { WebClient } from "@slack/web-api";
import { plainWords } from "../src/channels/slack/content.js";
import { SlackDirectory } from "../src/channels/slack/directory.js";
import { escapeForMarkdownBlock, markdownToMrkdwn } from "../src/channels/slack/format.js";
import { Logger } from "../src/shared/logger.js";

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

  test.each([
    [
      "<!channel> `a < b`\n```\na < b\n> ```\na < b\n```\n<!here>",
      "&lt;!channel> `a < b`\n```\na < b\n> ```\na < b\n```\n&lt;!here>",
    ],
    ["- ```\n  ls\n  ```\n\n<!channel> <T>", "- ```\n  ls\n  ```\n\n&lt;!channel> &lt;T>"],
    ["\\` <@U1> \\` `<!-- a -->`", "\\` &lt;@U1> \\` `<!-- a -->`"],
  ])("calls nobody in %j, and shows code as it stands", (markdown, block) => {
    expect(escapeForMarkdownBlock(markdown)).toBe(block);
  });
});

describe("what a person writes in Slack", () => {
  const directory = {
    personName: async (id: string) => (id === "U1" ? "Ann" : id),
    channelName: async (id: string) => (id === "C1" ? "#general" : undefined),
  } as unknown as SlackDirectory;

  test.each([
    ["<@U1> and <@U2|bob>", "@Ann and @U2"],
    ["<#C1|news>, <#C1|>, <#C1> and <#C2|>", "#news, #general, #general and #C2"],
    ["<https://a.example|a &amp; b> <!here> &lt;3", "a & b (https://a.example) @here <3"],
  ])("reads %j as %j", async (text, words) => {
    expect(await plainWords(text, directory)).toBe(words);
  });

  test("waits for no name it has heard before", async () => {
    const answers = [Promise.resolve({ user: { real_name: "Ann" } }), new Promise(() => undefined)];
    const web = { users: { info: () => answers.shift() } } as unknown as WebClient;
    const asking = new SlackDirectory(web, new Logger("error"));

    expect(await asking.personName("U1")).toBe("Ann");
    setSystemTime(Date.now() + 11 * 60_000);
    expect(await asking.personName("U1")).toBe("Ann");
    setSystemTime();
    expect(answers).toEqual([]);
  });
});
