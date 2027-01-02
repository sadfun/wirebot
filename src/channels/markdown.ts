/** An agent's Markdown line by line: its blocks, and cutting it to what one message takes. */

/** Fence, table and text are never cut inside when they fit a message whole. */
export interface Block {
  readonly kind: "fence" | "table" | "text" | "blank";
  readonly lines: string[];
  /** Of a fence without a closing line, what would close it. */
  open?: string | undefined;
}

/**
 * Cut Markdown into parts of at most `limit` characters, between paragraphs
 * where it can be. A code block or a table longer than a part goes on in the
 * next one: the fence is closed and opened again, the table's head repeated.
 * A fence that nothing closes may be one no more by then, and is cut as text.
 */
export function splitMarkdown(markdown: string, limit: number): readonly string[] {
  if (markdown.length <= limit) return markdown.length === 0 ? [] : [markdown];
  const parts: string[] = [];
  let part: string[] = [];
  let length = 0;
  const endPart = (): void => {
    const text = part
      .join("\n")
      .replace(/^(?:[ \t]*\n)+/u, "")
      .trimEnd();
    if (text.length > 0) parts.push(text);
    part = [];
    length = 0;
  };
  for (const piece of blocksOf(markdown).flatMap((block) => fitted(block, limit))) {
    if (part.length > 0 && length + lengthOf(piece) > limit) endPart();
    part.push(...piece);
    length += lengthOf(piece) + 1;
  }
  endPart();
  return parts;
}

/** The blocks of a text: joined with newlines they are the text again. */
export function blocksOf(markdown: string): readonly Block[] {
  const blocks: Block[] = [];
  for (const line of markdown.split("\n")) {
    const last = blocks.at(-1);
    // A quote ends with the first line outside of it, and a fence in it too.
    if (last?.open !== undefined && (isQuoted(line) || !isQuoted(last.open))) {
      last.lines.push(line);
      if (closes(line, last.open)) last.open = undefined;
      continue;
    }
    const open = opening(line);
    const kind = open === undefined ? kindOf(line) : "fence";
    if (last !== undefined && kind !== "fence" && last.kind === kind) last.lines.push(line);
    else blocks.push({ kind, lines: [line], open });
  }
  return blocks;
}

function kindOf(line: string): Block["kind"] {
  if (line.trim().length === 0) return "blank";
  return /^\s*\|.*\|\s*$/u.test(line) ? "table" : "text";
}

/** A fence, in a quote or a list too. What follows an opening one names the language. */
const fenceLine = /^((?:[\s>]|[-*+] |\d+[.)] )*)(`{3,}|~{3,})(.*)$/u;

/** The line that closes the fence a line opens; undefined when it opens none. */
function opening(line: string): string | undefined {
  const [, before = "", mark, after = ""] = fenceLine.exec(line) ?? [];
  const isInline = mark?.startsWith("`") === true && after.includes("`");
  if (mark === undefined || isInline) return undefined;
  return `${before.replaceAll(/[^\s>]/gu, " ")}${mark}`;
}

function closes(line: string, open: string): boolean {
  const [, mark] = /^[\s>]*(`{3,}|~{3,})\s*$/u.exec(line) ?? [];
  const isLongEnough = mark?.startsWith(open.replace(/^[\s>]*/u, "")) === true;
  return isLongEnough && isQuoted(line) === isQuoted(open);
}

function isQuoted(line: string): boolean {
  return /^\s*>/u.test(line);
}

/** A block as pieces that fit, each whole by itself. */
function fitted(block: Block, limit: number): readonly (readonly string[])[] {
  if (lengthOf(block.lines) <= limit) return [block.lines];
  const { head, body, foot } = framed(block);
  // A head that leaves no room is not worth repeating.
  const frame = lengthOf([...head, ...foot]) + 1;
  if (frame > limit / 2) return piecesOf(block.lines, limit);
  return piecesOf(body, limit - frame).map((piece) => [...head, ...piece, ...foot]);
}

/** What each piece of a block starts and ends with, and the lines to share out among them. */
function framed(block: Block): Readonly<Record<"head" | "body" | "foot", string[]>> {
  const { kind, lines, open } = block;
  const [first = "", second = ""] = lines;
  if (kind === "fence" && open === undefined) {
    return { head: [first], body: lines.slice(1, -1), foot: lines.slice(-1) };
  }
  if (kind === "table" && /^[\s|:-]+$/u.test(second)) {
    return { head: [first, second], body: lines.slice(2), foot: [] };
  }
  return { head: [], body: lines, foot: [] };
}

function piecesOf(lines: readonly string[], limit: number): readonly (readonly string[])[] {
  const pieces: string[][] = [[]];
  let length = 0;
  for (const line of lines.flatMap((whole) => splitLine(whole, limit))) {
    if (length > 0 && length + line.length > limit) {
      pieces.push([]);
      length = 0;
    }
    pieces.at(-1)?.push(line);
    length += line.length + 1;
  }
  return pieces;
}

/** A line longer than a message, at a space where one is near. */
function splitLine(line: string, limit: number): readonly string[] {
  const parts: string[] = [];
  let rest = line;
  while (rest.length > limit) {
    const space = rest.lastIndexOf(" ", limit - 1);
    const end = space > limit / 2 ? space + 1 : wholeCharacter(rest, limit);
    parts.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return [...parts, rest];
}

/** `index`, moved back out of a character written in two halves. */
function wholeCharacter(text: string, index: number): number {
  return /[\uD800-\uDBFF]/u.test(text.charAt(index - 1)) ? index - 1 : index;
}

function lengthOf(lines: readonly string[]): number {
  return lines.reduce((total, line) => total + line.length + 1, -1);
}

/** End code the text leaves open, so that what follows the text is not code too. */
export function closeCode(markdown: string): string {
  const open = blocksOf(markdown).at(-1)?.open;
  return open === undefined ? markdown : `${markdown}\n${open}`;
}
