/**
 * The agent's Markdown as Telegram's rich messages take it. Telegram reads an
 * image link as a file of the message's own, and refuses the whole message
 * over one it cannot fetch: so a link to a file that goes with the reply
 * becomes that file, and any other image an ordinary link.
 */
import { basename } from "node:path";
import { splitMessageText } from "../progress.js";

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
  return stretches(markdown)
    .map(({ text, fence }) =>
      fence !== undefined
        ? text
        : text.replace(imagesInText, (match: string, ...found: unknown[]) =>
            rewritten(match, found.at(-1) as Record<string, string | undefined>, file),
          ),
    )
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

/** End code the text leaves open, so that what follows the text is not code too. */
export function closeCode(markdown: string): string {
  const last = stretches(markdown).at(-1);
  return last?.fence === undefined || last.closed ? markdown : `${markdown}\n${last.fence.end}`;
}

/** The paragraphs of a text; fenced code is one, whatever is in it. */
export function paragraphsOf(markdown: string): readonly string[] {
  return stretches(markdown)
    .flatMap(({ text, fence }) => (fence === undefined ? text.split(/\n[ \t]*\n/u) : [text]))
    .map((paragraph) => paragraph.replaceAll(/^\n+|\n+$/gu, ""))
    .filter((paragraph) => paragraph.trim().length > 0);
}

/** Cut a text between paragraphs into parts of `limit` characters at most, code staying code. */
export function splitMarkdown(markdown: string, limit: number): readonly string[] {
  if (markdown.length <= limit) return [markdown];
  const parts: string[] = [];
  for (const piece of paragraphsOf(markdown).flatMap((text) => fitting(text, limit))) {
    const last = parts.at(-1);
    if (last !== undefined && last.length + 2 + piece.length <= limit) {
      parts[parts.length - 1] = `${last}\n\n${piece}`;
    } else {
      parts.push(piece);
    }
  }
  return parts;
}

/** A paragraph too long for one part, in pieces that are each what it was. */
function fitting(paragraph: string, limit: number): readonly string[] {
  if (paragraph.length <= limit) return [paragraph];
  const [stretch] = stretches(paragraph);
  if (stretch?.fence === undefined) return splitMessageText(paragraph, limit);
  const { start, end } = stretch.fence;
  const lines = paragraph.split("\n").slice(1, stretch.closed ? -1 : undefined);
  return splitMessageText(lines.join("\n"), limit - start.length - end.length - 2).map(
    (code) => `${start}\n${code}\n${end}`,
  );
}

/** Lines of a text that are fenced code, or that are not. */
interface Stretch {
  readonly text: string;
  readonly fence?: {
    /** The line that opens it. */
    readonly start: string;
    /** The line that closes it, where that one stands. */
    readonly end: string;
  };
  readonly closed: boolean;
}

/** A fence, in a quote or a list too. What follows an opening one names the language. */
const fenceLine = /^((?:[\s>]|[-*+] |\d+[.)] )*)(`{3,}|~{3,})(.*)$/u;

function stretches(markdown: string): readonly Stretch[] {
  const found: Stretch[] = [];
  let lines: string[] = [];
  let fence: Stretch["fence"];
  const end = (closed: boolean): void => {
    if (lines.length > 0) {
      found.push({ text: lines.join("\n"), closed, ...(fence === undefined ? {} : { fence }) });
    }
    lines = [];
    fence = undefined;
  };
  for (const line of markdown.split("\n")) {
    const [, before = "", mark = "", after = ""] = fenceLine.exec(line) ?? [];
    if (fence === undefined && mark.length > 0 && !(mark.startsWith("`") && after.includes("`"))) {
      end(true);
      fence = { start: line, end: `${before.replaceAll(/[^\s>]/gu, " ")}${mark}` };
      lines.push(line);
      continue;
    }
    lines.push(line);
    if (fence !== undefined && after.trim() === "" && closes(mark, fence.end)) end(true);
  }
  end(false);
  return found;
}

function closes(mark: string, end: string): boolean {
  const opened = end.replace(/^[\s>]*/u, "");
  return mark.startsWith(opened);
}
