/** The files a Telegram message carries, as references to fetch them by. */
import { basename, extname } from "node:path";
import type { Message, PhotoSize } from "grammy/types";
import { formatBytes } from "../../shared/text.js";

export interface TelegramFileReference {
  readonly fileId: string;
  readonly uniqueId: string;
  readonly description: string;
  readonly suggestedName: string;
  readonly mimeType?: string;
  readonly size?: number;
  readonly nativeImage: boolean;
  readonly voiceMessage?: boolean;
}

export function describeTelegramFile(file: TelegramFileReference): string {
  const metadata = [
    file.suggestedName,
    file.mimeType,
    file.size === undefined ? undefined : formatBytes(file.size),
  ].filter((value): value is string => value !== undefined);
  return metadata.length === 0 ? file.description : `${file.description} (${metadata.join(", ")})`;
}

/** What a file came with: the message itself, or one it answers or quotes. */
export type ContextKind = "current" | "reply" | "external" | "reference";

interface FileLike {
  readonly file_id: string;
  readonly file_unique_id: string;
  readonly file_name?: string;
  readonly mime_type?: string;
  readonly file_size?: number;
}

/** The files found so far in the messages a turn begins with, each kept once. */
export interface CarriedFiles {
  readonly files: TelegramFileReference[];
  readonly fileIds: Set<string>;
}

const NATIVE_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const NATIVE_IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);

export function addSticker(
  state: CarriedFiles,
  context: ContextKind,
  sticker: NonNullable<Message["sticker"]>,
  kind: string,
): void {
  const extension = sticker.is_video ? ".webm" : sticker.is_animated ? ".tgs" : ".webp";
  const mime = sticker.is_video
    ? "video/webm"
    : sticker.is_animated
      ? "application/x-tgsticker"
      : "image/webp";
  addFile(state, {
    fileId: sticker.file_id,
    uniqueId: sticker.file_unique_id,
    description: fileDescription(context, kind),
    suggestedName: `sticker${extension}`,
    mimeType: mime,
    size: sticker.file_size,
    nativeImage: !sticker.is_video && !sticker.is_animated,
  });
}

export function addLivePhoto(
  state: CarriedFiles,
  context: ContextKind,
  livePhoto: NonNullable<Message["live_photo"]>,
  kind: string,
): void {
  if (livePhoto.photo !== undefined) addPhoto(state, context, `${kind} still`, livePhoto.photo);
  addStandardFile(state, context, `${kind} video`, livePhoto, "live-photo.mp4", "video/mp4");
}

export function addPhoto(
  state: CarriedFiles,
  context: ContextKind,
  kind: string,
  photos: readonly PhotoSize[],
): void {
  const photo = largestPhoto(photos);
  if (photo === undefined) return;
  addFile(state, {
    fileId: photo.file_id,
    uniqueId: photo.file_unique_id,
    description: fileDescription(context, kind),
    suggestedName: "photo.jpg",
    mimeType: "image/jpeg",
    size: photo.file_size,
    nativeImage: true,
  });
}

export function addStandardFile(
  state: CarriedFiles,
  context: ContextKind,
  kind: string,
  file: FileLike,
  fallbackName: string,
  fallbackMime?: string,
  voiceMessage = false,
): void {
  const mimeType = file.mime_type ?? fallbackMime;
  const suggestedName = safeFileName(file.file_name, fallbackName);
  addFile(state, {
    fileId: file.file_id,
    uniqueId: file.file_unique_id,
    description: fileDescription(context, kind),
    suggestedName,
    mimeType,
    size: file.file_size,
    nativeImage: isNativeImage(mimeType, suggestedName),
    voiceMessage,
  });
}

function addFile(
  state: CarriedFiles,
  input: {
    readonly fileId: string;
    readonly uniqueId: string;
    readonly description: string;
    readonly suggestedName: string;
    readonly mimeType?: string | undefined;
    readonly size?: number | undefined;
    readonly nativeImage: boolean;
    readonly voiceMessage?: boolean | undefined;
  },
): void {
  if (state.fileIds.has(input.uniqueId)) return;
  state.fileIds.add(input.uniqueId);
  state.files.push({
    fileId: input.fileId,
    uniqueId: input.uniqueId,
    description: input.description,
    suggestedName: safeFileName(input.suggestedName, "telegram-file"),
    ...(input.mimeType === undefined ? {} : { mimeType: input.mimeType }),
    ...(input.size === undefined ? {} : { size: input.size }),
    nativeImage: input.nativeImage,
    ...(input.voiceMessage === true ? { voiceMessage: true } : {}),
  });
}

function largestPhoto(photos: readonly PhotoSize[]): PhotoSize | undefined {
  return photos.reduce<PhotoSize | undefined>((largest, photo) => {
    if (largest === undefined) return photo;
    const area = photo.width * photo.height;
    const largestArea = largest.width * largest.height;
    if (area !== largestArea) return area > largestArea ? photo : largest;
    return (photo.file_size ?? 0) > (largest.file_size ?? 0) ? photo : largest;
  }, undefined);
}

function fileDescription(context: ContextKind, kind: string): string {
  const prefix = {
    current: "Telegram",
    reply: "Replied-to Telegram",
    external: "External-reply Telegram",
    reference: "Referenced Telegram",
  }[context];
  return `${prefix} ${kind}`;
}

export function animationName(animation: NonNullable<Message["animation"]>): string {
  return animation.mime_type?.toLowerCase().startsWith("image/gif")
    ? "animation.gif"
    : "animation.mp4";
}

export function audioName(audio: NonNullable<Message["audio"]>): string {
  if (audio.file_name) return audio.file_name;
  return `${audio.title ?? "audio"}${extensionForMime(audio.mime_type) || ".mp3"}`;
}

function isNativeImage(mimeType: string | undefined, name: string): boolean {
  const normalizedMime = mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (normalizedMime !== undefined) return NATIVE_IMAGE_MIMES.has(normalizedMime);
  return NATIVE_IMAGE_EXTENSIONS.has(extname(name).toLowerCase());
}

function extensionForMime(mimeType: string | undefined): string {
  switch (mimeType?.split(";", 1)[0]?.trim().toLowerCase()) {
    case "image/jpeg":
      return ".jpg";
    case "image/png":
      return ".png";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    case "video/mp4":
      return ".mp4";
    case "video/webm":
      return ".webm";
    case "audio/mpeg":
      return ".mp3";
    case "audio/ogg":
      return ".ogg";
    case "application/pdf":
      return ".pdf";
    default:
      return "";
  }
}

export function safeFileName(raw: string | undefined, fallback: string): string {
  const base = basename((raw ?? fallback).replaceAll("\\", "/"));
  const cleaned = [...base]
    .map((character) => (character < " " || character === "\u007f" ? "_" : character))
    .join("")
    .trim();
  return cleaned === "" || cleaned === "." || cleaned === ".." ? fallback : cleaned.slice(0, 180);
}
