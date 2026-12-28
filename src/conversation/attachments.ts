/**
 * How an agent attaches files to what it writes: a line of its own,
 * `<attach path="artifacts/report.pdf"/>`, for each file. The person sees the
 * file in place of the line. Nothing else attaches, a link to a file least of
 * all: agents write those of code they only speak of. A tag in code is quoted,
 * as when the agent explains it, and stays as it is written.
 */

/** Fenced code, open to the end when unclosed. Ticks that end in the same line are code within it. */
const fenced =
  /^ {0,3}(?<fence>`{3,}(?![^\n]*`)|~{3,})[^\n]*(?:\n[\s\S]*?(?:^ {0,3}\k<fence>[`~]*[ \t]*$|$(?![\s\S]))|$)/u;
/** The same within a list or a quote. Not closed within it, it is only a fence spoken of. */
const fencedInside =
  /^(?:[ \t>]|[-*+][ \t]|\d+[.)][ \t])+(?<inside>`{3,}(?![^\n]*`)|~{3,})[^\n]*(?:\n(?![^\s>])[^\n]*)*?\n[ \t>]+\k<inside>[`~]*[ \t]*$/u;
const withinLine = /(?<ticks>`+)(?!`)[^\n]*?[^`\n]\k<ticks>(?!`)/u;
const code = new RegExp(
  [fenced, fencedInside, withinLine].map(({ source }) => source).join("|"),
  "gmu",
);
/** A tag with its attributes, and the spaces after it. */
const tag =
  /<attach((?:\s+[\w:-]+\s*=\s*(?:"[^"\n]*"|'[^'\n]*'))+)\s*(?:\/>|>\s*<\/attach\s*>|>)( *)/giu;
const pathOf = /\spath\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')/iu;
/** What tags on lines of their own leave between paragraphs. */
const blankLines = /\n[ \t]*\n(?:[ \t]*\n)+/gu;
/** The start of a tag not yet written to its end. */
const unfinished = /<(?:a(?:t(?:t(?:a(?:c(?:h(?:\s[^<>\n]*)?)?)?)?)?)?)?$/iu;

export interface Attached {
  /** The text as the person gets it, without the tags. */
  readonly text: string;
  /** The paths the tags name, in order, each once. */
  readonly paths: readonly string[];
}

/** Take the attachments out of a finished text. */
export function takeAttachments(text: string): Attached {
  if (!/<attach/iu.test(text)) return { text, paths: [] };
  const paths = new Set<string>();
  const kept = outsideCode(text, (part) => {
    const without = part.replaceAll(tag, (whole, attributes: string, after: string, at: number) => {
      const named = pathOf.exec(attributes);
      if (named === null) return whole;
      const path = (named[1] ?? named[2] ?? "").trim();
      if (path.length > 0) paths.add(path);
      return part.charAt(at - 1) === " " ? "" : after;
    });
    return without === part ? part : without.replaceAll(blankLines, "\n\n");
  });
  return { text: kept.trim(), paths: [...paths] };
}

/** A text still being written, as a preview shows it: without its tags, nor the start of one. */
export function previewText(text: string): string {
  return takeAttachments(text).text.replace(unfinished, "").trimEnd();
}

/** Change what stands outside code. */
function outsideCode(text: string, change: (part: string) => string): string {
  let changed = "";
  let from = 0;
  for (const quoted of text.matchAll(code)) {
    changed += change(text.slice(from, quoted.index)) + quoted[0];
    from = quoted.index + quoted[0].length;
  }
  return changed + change(text.slice(from));
}
