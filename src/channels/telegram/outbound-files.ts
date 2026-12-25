/**
 * Judging a file before it is sent: what Telegram can show it as, by what is
 * in it rather than by its name, and whether a bot may send it at all.
 */
import { type FileHandle, open } from "node:fs/promises";
import { extname } from "node:path";
import type { LostFile, OutboundAttachment } from "../../core/channel.js";
import { formatBytes } from "../../shared/text.js";
import { safeFileName } from "./carried-files.js";

export type OutboundFileKind = "photo" | "video" | "animation" | "audio" | "voice" | "document";

export interface OutboundFile {
  readonly kind: OutboundFileKind;
  readonly path: string;
  /** As the reply's text names it: links in the text find the file by it. */
  readonly linkedAs: string;
  /** As people see it. */
  readonly name: string;
}

interface JudgedFiles {
  readonly files: readonly OutboundFile[];
  /** The files that cannot go. */
  readonly refused: readonly LostFile[];
}

const megabyte = 1_024 * 1_024;
const largestPhoto = 10 * megabyte;
/** Telegram takes a photo up to this width and height together, and this many times longer than wide. */
const photoSides = 10_000;
const photoRatio = 20;
/** Real pictures have a few dozen markers before the frame; a broken one is not read to its end. */
const mostMarkers = 1_000;

export async function judgeFiles(
  attachments: readonly OutboundAttachment[],
  limitMegabytes: number,
): Promise<JudgedFiles> {
  const judged = await Promise.all(
    attachments.map(async (attachment) => await judge(attachment, limitMegabytes)),
  );
  return {
    files: judged.flatMap((file) => ("kind" in file ? [file] : [])),
    refused: judged.flatMap((file) => ("kind" in file ? [] : [file])),
  };
}

/** The file as it can be sent, or why it cannot. */
async function judge(
  attachment: OutboundAttachment,
  limitMegabytes: number,
): Promise<OutboundFile | LostFile> {
  const { filename } = attachment;
  const refused = (reason: string): LostFile => ({ filename, reason });
  let file: FileHandle | undefined;
  try {
    file = await open(attachment.path, "r");
    const { size } = await file.stat();
    if (size === 0) return refused("it is empty");
    if (size > limitMegabytes * megabyte) {
      return refused(`it is ${formatBytes(size)}, and Telegram takes ${limitMegabytes} MB at most`);
    }
    const kind = await kindOf(file, size, extname(filename).toLowerCase());
    const name = safeFileName(filename, "attachment");
    return { kind, path: attachment.path, linkedAs: filename, name };
  } catch {
    return refused("it could not be read");
  } finally {
    await file?.close().catch(() => undefined);
  }
}

async function kindOf(
  file: FileHandle,
  size: number,
  extension: string,
): Promise<OutboundFileKind> {
  const head = await read(file, 0, 64);
  const dimensions = pngDimensions(head) ?? (await jpegDimensions(file, head));
  if (dimensions !== undefined) return fitsPhoto(dimensions, size) ? "photo" : "document";
  const text = head.toString("latin1");
  if (text.startsWith("GIF8")) return "animation";
  if (text.startsWith("OggS") && text.includes("OpusHead")) return "voice";
  // An MP4 container holds a film, a song or a photo: its name says which.
  if (text.slice(4, 8) === "ftyp") {
    if (extension === ".mp4") return "video";
    return extension === ".m4a" ? "audio" : "document";
  }
  if (extension === ".mp3" && (text.startsWith("ID3") || isMpegFrame(head))) return "audio";
  return "document";
}

interface Dimensions {
  readonly width: number;
  readonly height: number;
}

function fitsPhoto({ width, height }: Dimensions, size: number): boolean {
  const shorter = Math.min(width, height);
  return (
    size <= largestPhoto &&
    shorter > 0 &&
    width + height <= photoSides &&
    Math.max(width, height) / shorter <= photoRatio
  );
}

function pngDimensions(head: Buffer): Dimensions | undefined {
  if (head.length < 24 || head.toString("latin1", 0, 8) !== "\x89PNG\r\n\x1a\n") return undefined;
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
}

/** A JPEG says its size in a frame header, somewhere after its previews and profiles. */
async function jpegDimensions(file: FileHandle, head: Buffer): Promise<Dimensions | undefined> {
  if (head.length < 4 || head.readUInt16BE(0) !== 0xffd8) return undefined;
  let position = 2;
  for (let markers = 0; markers < mostMarkers; markers += 1) {
    const segment = await read(file, position, 9);
    if (segment.length < 9 || segment[0] !== 0xff) return undefined;
    const marker = segment[1] ?? 0;
    if (isFrameHeader(marker)) {
      return { width: segment.readUInt16BE(7), height: segment.readUInt16BE(5) };
    }
    // A marker may have any number of 0xFF before it, and its segment's length after it.
    position += marker === 0xff ? 1 : 2 + segment.readUInt16BE(2);
  }
  return undefined;
}

/** SOF0 to SOF15, less the three markers among them that begin something else. */
function isFrameHeader(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
}

function isMpegFrame(head: Buffer): boolean {
  return head.length > 1 && (head.readUInt16BE(0) & 0xffe0) === 0xffe0;
}

async function read(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, position);
  return buffer.subarray(0, bytesRead);
}
