/**
 * Composing a reply's text and files into Telegram's rich messages, as few as
 * they fit in: a file stands where the text shows it, and the others together.
 */
import { InputFile } from "grammy";
import type { InputRichMessage, InputRichMessageMedia } from "grammy/types";
import { blocksOf, splitMarkdown } from "../markdown.js";
import { rewriteImages } from "./markdown.js";
import type { OutboundFile, OutboundFileKind } from "./outbound-files.js";

const textLimit = 32_768;
const filesPerMessage = 50;
const photosPerCollage = 10;
/**
 * Telegram shows a long message cut, with "Show more" under it, at about 7,000
 * characters or 19 blocks: files after such a text would be out of sight.
 */
const unfoldedText = 6_000;
const unfoldedParagraphs = 15;

/** One rich message in the making. */
export interface RichPart {
  /** Its text, with a link where a file stands in it; empty for files alone. */
  readonly body: string;
  readonly placed: readonly LinkedFile[];
  /** The files the text does not show, which go before or after it. */
  readonly beside: readonly LinkedFile[];
}

interface LinkedFile {
  readonly id: string;
  readonly file: OutboundFile;
}

/** `text` is Markdown that leaves no code open: a link in code is no file. */
export function composeReply(text: string, files: readonly OutboundFile[]): readonly RichPart[] {
  const linked = files.map((file, index) => ({ id: `f${index + 1}`, file }));
  const { body, placed } = placeInText(text, linked);
  const rest = linked.filter((file) => !placed.includes(file));
  const beside = rest.slice(0, filesPerMessage - placed.length);
  const limit = textLimit - arrange(beside).length - 2;
  const bodies = body.length === 0 ? [""] : splitMarkdown(body, limit);
  return [
    ...bodies.map((part, index) => ({
      body: part,
      placed: placed.filter((file) => part.includes(linkTo(file))),
      beside: index === 0 ? beside : [],
    })),
    ...composeFiles(rest.slice(beside.length)),
  ];
}

/** Rich messages of files alone. */
function composeFiles(files: readonly LinkedFile[]): readonly RichPart[] {
  if (files.length === 0) return [];
  const beside = files.slice(0, filesPerMessage);
  return [{ body: "", placed: [], beside }, ...composeFiles(files.slice(filesPerMessage))];
}

export function filesOf(part: RichPart): readonly OutboundFile[] {
  return [...part.placed, ...part.beside].map(({ file }) => file);
}

/** What a part says, without its files. */
export function textOf(part: RichPart): string {
  return part.placed.reduce((text, file) => text.replace(linkTo(file), ""), part.body).trim();
}

/** The same part with every file as a document, which Telegram takes whatever is in it. */
export function withDocuments(part: RichPart): RichPart {
  const plain = ({ id, file }: LinkedFile): LinkedFile => ({ id, file: asDocument(file) });
  return {
    body: part.placed.reduce(
      (text, file) => text.replace(linkTo(file), linkTo(plain(file))),
      part.body,
    ),
    placed: part.placed.map(plain),
    beside: part.beside.map(plain),
  };
}

export function asDocument(file: OutboundFile): OutboundFile {
  return { ...file, kind: "document" };
}

export function richMessage(part: RichPart): InputRichMessage {
  const { body } = part;
  const paragraphs = blocksOf(body).filter(({ kind }) => kind !== "blank");
  const isFolded = body.length > unfoldedText || paragraphs.length > unfoldedParagraphs;
  const links = arrange(part.beside);
  const inOrder = isFolded ? [links, body] : [body, links];
  const files = [...part.placed, ...part.beside];
  return {
    markdown: inOrder.filter((part) => part.length > 0).join("\n\n"),
    ...(files.length === 0 ? {} : { media: files.map(richMedia) }),
  };
}

function richMedia({ id, file }: LinkedFile): InputRichMessageMedia {
  const media = inputFile(file);
  return { id, media: file.kind === "voice" ? { type: "voice_note", media } : inputMedia(file) };
}

/** A file as an album or a rich message takes it. */
export function inputMedia(file: OutboundFile): {
  readonly type: Exclude<OutboundFileKind, "voice">;
  readonly media: InputFile;
  readonly disable_content_type_detection?: true;
} {
  const media = inputFile(file);
  // Else Telegram may make a picture sent as a file into a photo again.
  return file.kind === "document" || file.kind === "voice"
    ? { type: "document", media, disable_content_type_detection: true }
    : { type: file.kind, media };
}

/** The Bot API server reads a name as a form's: with percent codes, and up to a semicolon. */
export function inputFile(file: OutboundFile): InputFile {
  return new InputFile(file.path, encodeURIComponent(file.name));
}

/** Put the files the text shows as images where it shows them, each once. */
function placeInText(
  text: string,
  files: readonly LinkedFile[],
): { readonly body: string; readonly placed: readonly LinkedFile[] } {
  const placed: LinkedFile[] = [];
  const body = rewriteImages(text, (name) => {
    // Of two files of one name, the text does not say which.
    const [file, ...others] = files.filter(({ file: { linkedAs } }) => linkedAs === name);
    if (file === undefined || others.length > 0 || placed.includes(file)) return undefined;
    if (placed.length === filesPerMessage) return undefined;
    placed.push(file);
    return linkTo(file);
  });
  return { body, placed };
}

/** Files that stand together: the pictures as a mosaic, then everything else, kind by kind. */
function arrange(files: readonly LinkedFile[]): string {
  const of = (...kinds: readonly OutboundFileKind[]): readonly LinkedFile[] =>
    files.filter(({ file }) => kinds.includes(file.kind));
  return [
    ...collages(of("photo", "video")),
    ...[...of("animation"), ...of("audio", "voice"), ...of("document")].map(linkTo),
  ].join("\n\n");
}

function collages(files: readonly LinkedFile[]): readonly string[] {
  if (files.length === 0) return [];
  const links = files.slice(0, photosPerCollage).map(linkTo);
  const collage =
    links.length === 1 ? links : [`<tg-collage>\n\n${links.join("\n")}\n\n</tg-collage>`];
  return [...collage, ...collages(files.slice(photosPerCollage))];
}

const linkNames: Readonly<Record<OutboundFileKind, string>> = {
  photo: "photo",
  video: "video",
  animation: "video",
  audio: "audio",
  voice: "audio",
  document: "document",
};

function linkTo({ id, file }: LinkedFile): string {
  return `![](tg://${linkNames[file.kind]}?id=${id})`;
}
