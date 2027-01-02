/** An agent's Markdown for Slack's markdown block, which draws it as it is, but for what it reads as a tag. */
import { fenceAfter } from "../markdown.js";

/** Write `<` so that the block shows it. In code Slack shows it as it stands. */
export function escapeForMarkdownBlock(markdown: string): string {
  let open: string | undefined;
  return markdown
    .split("\n")
    .map((line) => {
      const code = open !== undefined;
      // Code in a quote or a list is escaped too: how Slack reads it there is not known, and a tag may call everyone.
      if (/^ {0,3}(?:```|~~~)/u.test(line)) open = fenceAfter(line, open);
      return code || open !== undefined ? line : escapeOutsideCode(line);
    })
    .join("\n");
}

function escapeOutsideCode(line: string): string {
  return line.replaceAll(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|</gu, (match) =>
    match === "<" ? "&lt;" : match,
  );
}
