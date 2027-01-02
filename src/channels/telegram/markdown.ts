/**
 * The agent's Markdown as Telegram's rich messages take it. Telegram reads an
 * image link as a file of the message's own, and refuses the whole message
 * over one it cannot fetch: so a link to a file that goes with the reply
 * becomes that file, and any other image an ordinary link.
 */
import { basename } from "node:path";
import { blocksOf } from "../markdown.js";

/** `![words](target "title")`, the target in angle brackets or with its own brackets balanced. */
const image =
  /!\[((?:\\.|[^[\]\\]|\[[^[\]]*\])*)\]\(\s*(<[^<>\n]*>|(?:\\.|[^\s()\\]|\((?:\\.|[^\s()\\])*\))+)(?:\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))?\s*\)/;

/** What to change, and what to step over on the way, each looked for in this order. */
const imagesInText = new RegExp(
  [
    `(?<alone>^ {0,3}(?:${image.source}[ \\t]*)+$)`,
    "(?<code>(?<!`)(?<ticks>`+)(?!`)(?:(?!\\n[ \\t]*\\n)[^])*?(?<!`)\\k<ticks>(?!`))",
    "(?<escaped>\\\\[^])",
    `\\[(?<linked>${image.source})\\](?=\\()`,
    `(?<inline>${image.source})`,
    // By reference: a link without its exclamation mark.
    "!(?=\\[[^[\\]\\n]*\\]\\[[^[\\]\\n]*\\])",
  ].join("|"),
  "gm",
);

/**
 * Rewrite the images outside code. `file` gives the Markdown that shows the
 * file of a name, where the reply has it. Telegram shows a file as a paragraph
 * of its own, so one that stands in a sentence, a list or a table is left to
 * go with the others, and its words stay.
 */
export function rewriteImages(
  markdown: string,
  file: (name: string) => string | undefined,
): string {
  const outsideCode = (text: string): string =>
    text.replace(imagesInText, (match: string, ...found: unknown[]) =>
      rewritten(match, found.at(-1) as Record<string, string | undefined>, file),
    );
  return blocksOf(markdown)
    .map(({ kind, lines }) => (kind === "fence" ? lines.join("\n") : outsideCode(lines.join("\n"))))
    .join("\n");
}

/** The same for a text whose files do not go with it. */
export function withoutImages(markdown: string): string {
  return rewriteImages(markdown, () => undefined);
}

function rewritten(
  match: string,
  groups: Record<string, string | undefined>,
  file: (name: string) => string | undefined,
): string {
  if (groups.code !== undefined || groups.escaped !== undefined) return match;
  if (groups.linked !== undefined) return `[${imageWords(groups.linked)}]`;
  if (groups.inline !== undefined) return imageLink(groups.inline);
  if (groups.alone === undefined) return "";
  const images = groups.alone.match(new RegExp(image.source, "g")) ?? [];
  const shown = images.map((link) => file(imageName(link)) ?? file(decoded(imageName(link))));
  if (shown.every((markdown) => markdown === undefined)) return images.map(imageLink).join(" ");
  const paragraphs = images.map((link, index) => shown[index] ?? imageLink(link));
  return `\n${paragraphs.join("\n\n")}\n`;
}

/** An image as an ordinary link, or as its words alone where the link would open nothing. */
function imageLink(link: string): string {
  // Telegram writes its own emoji and times this way too.
  if (/^tg:\/\/(?:emoji|time)\?/u.test(imageTarget(link))) return link;
  const isOnTheWeb = /^https?:/iu.test(imageTarget(link));
  return isOnTheWeb ? `[${imageWords(link)}](${image.exec(link)?.[2]})` : imageWords(link);
}

function imageWords(link: string): string {
  const words = image.exec(link)?.[1]?.trim() ?? "";
  return words.length > 0 ? words : escapeMarkdown(imageName(link)) || "image";
}

function imageTarget(link: string): string {
  return (image.exec(link)?.[2] ?? "").replace(/^<(.*)>$/u, "$1");
}

/** The file an image names, as the reply's attachments are named. */
function imageName(link: string): string {
  return basename(imageTarget(link).replaceAll(/\\([!-/:-@[-`{-~])/gu, "$1"));
}

/** A name a link had to write in percent codes, as one with a space. */
function decoded(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** Words shown as they are, whatever Markdown would make of them. */
export function escapeMarkdown(text: string): string {
  return text.replaceAll(/[\\`*_~|=$<>[\]#]/gu, "\\$&");
}
