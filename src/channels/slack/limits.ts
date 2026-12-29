/**
 * The sizes Slack takes, and cutting text to them. Slack counts the `text` of
 * an edit in UTF-8 bytes, so a length in characters says little about a text
 * that is not English.
 */

/** A message's `text`, in bytes: `chat.update` refuses one over 4,000, and any message may be edited. */
export const textByteLimit = 3_800;
/** A section block takes 3,000 characters; bytes are never fewer. */
export const sectionByteLimit = 3_000;
/**
 * A markdown block takes 12,000 characters, which Slack counts after it has
 * rewritten some, and a table in it 10,000: a longer one has the whole block refused.
 */
export const markdownLimit = 10_000;
/** A button's or an option's label, and an option's description, in characters. */
export const labelLimit = 75;
export const filesPerMessage = 10;

/** `text`, cut to what fits, with an ellipsis when something was cut. */
export function cutToBytes(text: string, limit: number): string {
  return Buffer.byteLength(text) <= limit ? text : `${startWithin(text, limit - 3).trimEnd()}…`;
}

/** Cut a text into parts that fit, at the end of a line where one is near. */
export function splitToBytes(text: string, limit: number): readonly string[] {
  const parts: string[] = [];
  let rest = text;
  while (Buffer.byteLength(rest) > limit) {
    const start = startWithin(rest, limit);
    const newline = start.lastIndexOf("\n");
    const part = newline > start.length / 2 ? start.slice(0, newline) : start;
    parts.push(part);
    rest = rest.slice(part.length).replace(/^\n/u, "");
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}

/** The longest start of `text` that fits, splitting neither a character nor an entity such as `&lt;`. */
function startWithin(text: string, limit: number): string {
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(character);
    if (bytes > limit) break;
    end += character.length;
  }
  return end === text.length ? text : text.slice(0, end).replace(/&[a-z]{0,3}$/u, "");
}
