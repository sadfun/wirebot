/** Between Markdown, Slack's own mrkdwn, and plain text. */
import { blocksOf, splitMarkdown } from "../markdown.js";
import { splitToBytes } from "./limits.js";

/**
 * Convert standard Markdown produced by the agent into Slack's mrkdwn dialect.
 *
 * The conversion is heuristic: Slack has no headings or tables, single
 * asterisks mean bold instead of italic, and links use `<url|label>`. Code
 * fences and inline code spans pass through untouched apart from the entity
 * escaping Slack requires everywhere.
 */
export function markdownToMrkdwn(markdown: string): string {
  return blocksOf(markdown)
    .map(({ kind, lines }) => {
      const text = lines.join("\n");
      // In a quote the marks of the quote count, in code as around it.
      if (kind === "fence" && !text.startsWith(">")) return escapeSlackEntities(text);
      return kind === "table" && lines.length > 1 ? renderTable(lines) : convertText(text);
    })
    .join("\n");
}

/** Below this, a part of Markdown is too little to be worth cutting by its own marks. */
const smallestPart = 200;

/**
 * Markdown as mrkdwn in parts of at most `limit` bytes. Mrkdwn cannot be cut
 * without breaking its code blocks, so the Markdown is, and into smaller parts
 * until each fits: the conversion makes some texts longer than others.
 */
export function mrkdwnParts(markdown: string, limit: number): readonly string[] {
  for (let size = limit; size >= smallestPart; size = Math.floor(size * 0.8)) {
    const parts = splitMarkdown(markdown, size).map(markdownToMrkdwn);
    if (parts.every((part) => Buffer.byteLength(part) <= limit)) return parts;
  }
  return splitToBytes(markdownToMrkdwn(markdown), limit);
}

/** A cell longer than this stands out of its column: the rest is not padded to it. */
const widestColumn = 40;

function renderTable(tableLines: readonly string[]): string {
  const rows = tableLines
    .map((line) =>
      line
        .trim()
        .replace(/^\|/u, "")
        .replace(/\|$/u, "")
        .split("|")
        .map((cell) => cell.trim()),
    )
    .filter((cells) => !cells.every((cell) => cell.length === 0 || /^:?-+:?$/u.test(cell)));
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, column) => {
      widths[column] = Math.min(Math.max(widths[column] ?? 0, cell.length), widestColumn);
    });
  }
  const body = rows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths[column] ?? 0))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
  return `\`\`\`\n${escapeSlackEntities(body)}\n\`\`\``;
}

/** Text outside code blocks and tables; its inline code stays as it is. */
function convertText(text: string): string {
  return text
    .split(/(`[^`\n]+`)/u)
    .map((part, index) => (index % 2 === 1 ? escapeSlackEntities(part) : convertWords(part)))
    .join("");
}

function convertWords(text: string): string {
  return (
    escapeSlackEntities(text)
      // Markdown images and links become Slack links. The label drops `|`, which
      // Slack reserves as its own separator. Local filesystem targets cannot be
      // opened by the reader, so they render as inline code instead of a link.
      .replaceAll(/!?\[([^\]\n]*)\]\((\S+?)\)/gu, (_match, label: string, url: string) => {
        const safeLabel = label.replaceAll("|", "/").trim();
        if (!/^(?:https?|mailto):/iu.test(url)) {
          return safeLabel.length === 0 ? `\`${url}\`` : `${safeLabel} (\`${url}\`)`;
        }
        return safeLabel.length === 0 ? `<${url}>` : `<${url}|${safeLabel}>`;
      })
      .replaceAll(/\*\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*\*/gu, "**_$1_**")
      // Italics first: bold, then written with one asterisk, would read as italics.
      .replaceAll(/(?<![\w*])\*(?=[^\s*])([^*\n]+?)(?<=[^\s*])\*(?![\w*])/gu, "_$1_")
      // Headings become bold lines.
      .replaceAll(
        /^#{1,6}[ \t]+(.+?)[ \t]*#*$/gmu,
        (_match, heading: string) => `*${heading.replaceAll(/\*\*|__/gu, "")}*`,
      )
      .replaceAll(/\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*/gu, "*$1*")
      .replaceAll(/__(?=\S)([\s\S]+?)(?<=\S)__/gu, "*$1*")
      .replaceAll(/~~(?=\S)([^~\n]+?)(?<=\S)~~/gu, "~$1~")
      // List bullets: `*` and `+` markers would collide with bold; `•` reads well.
      .replaceAll(/^([ \t]*)[*+-][ \t]+/gmu, "$1• ")
      // Escaping turned Markdown blockquotes into `&gt;`; Slack needs a literal `>`.
      .replaceAll(/^&gt;[ \t]?/gmu, "> ")
  );
}

/** The tags that call people. */
const call = /<(?=@[A-Z0-9]|!(?:channel|everyone|here|subteam)\b)/gu;

/**
 * Write `<` so that Slack's markdown block, which draws Markdown as it is, shows
 * it and reads no tag in it. In code it stands as it is; but for code in a quote
 * or a list, as how Slack reads that is not known. Nor is it sure to see code
 * where this does, so what would call people is written so everywhere.
 */
export function escapeForMarkdownBlock(markdown: string): string {
  return blocksOf(markdown.replaceAll(call, "&lt;"))
    .map(({ kind, lines }) => {
      const text = lines.join("\n");
      return kind === "fence" && /^ {0,3}[`~]/u.test(text) ? text : escapeOutsideCode(text);
    })
    .join("\n");
}

function escapeOutsideCode(text: string): string {
  return text.replaceAll(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|</gu, (match) =>
    match === "<" ? "&lt;" : match,
  );
}

export function escapeSlackEntities(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * Decode the mrkdwn markup of an incoming Slack message into plain text for
 * the agent: entity escapes are reversed and links and calls become readable.
 * The people and channels in it have their names already.
 */
export function mrkdwnToPlainText(text: string): string {
  let result = text;
  result = result.replaceAll(
    /<(https?:\/\/[^|>]+)\|([^>]*)>/gu,
    (_match, url: string, label: string) => (label.length === 0 ? url : `${label} (${url})`),
  );
  result = result.replaceAll(/<(https?:\/\/[^|>]+)>/gu, "$1");
  result = result.replaceAll(
    /<!([a-z]+)(?:\|([^>]*))?>/gu,
    (_match, name: string, label?: string) =>
      label !== undefined && label.length > 0 ? label : `@${name}`,
  );
  result = result.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  return result;
}
