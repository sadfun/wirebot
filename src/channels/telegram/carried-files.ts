/** The files a Telegram message carries, as references to fetch them by. */
import { basename, extname } from "node:path";
import type { Audio, LivePhoto, PhotoSize, Sticker } from "grammy/types";
import type { InboundAttachment } from "../../core/channel.js";
import { formatBytes } from "../../shared/text.js";

export interface TelegramFileReference {
  readonly fileId: string;
  readonly description: string;
  readonly suggestedName: string;
  readonly mimeType: string | undefined;
  readonly size: number | undefined;
  readonly kind: InboundAttachment["kind"];
}

export function describeTelegramFile(file: TelegramFileReference): string {
  const metadata = [
    file.suggestedName,
    file.mimeType,
    file.size === undefined ? undefined : formatBytes(file.size),
  ].filter((value): value is string => value !== undefined);
  return `${file.description} (${metadata.join(", ")})`;
}

interface FileLike {
  readonly file_id: string;
  readonly file_unique_id: string;
  readonly file_name?: string;
  readonly mime_type?: string;
  readonly file_size?: number;
}

/** What comes with files: a message, a part of a poll, a game, a block of a rich message. */
export interface MediaCarrier {
  readonly photo?: readonly PhotoSize[];
  readonly live_photo?: LivePhoto;
  readonly sticker?: Sticker;
  readonly animation?: FileLike;
  readonly audio?: Audio;
  readonly document?: FileLike;
  readonly video?: FileLike;
  readonly video_note?: FileLike;
  readonly voice?: FileLike;
}

/** A word on what was taken, and its title, where it has one of its own. */
export interface TakenMedia {
  readonly kind: string;
  readonly title?: string | undefined;
}

/**
 * Take the files of a carrier; `part` tells them from those of the message
 * itself. What is taken comes back to be named, but for a sticker, which has
 * more to say than its kind.
 */
export type TakeMedia = (carrier: MediaCarrier, part?: string) => TakenMedia[];

const nativeImageMimes = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const nativeImageExtensions = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);

/** The files found so far in the messages a turn begins with, each kept once. */
export class CarriedFiles {
  readonly #files = new Map<string, TelegramFileReference>();

  public get all(): readonly TelegramFileReference[] {
    return [...this.#files.values()];
  }

  /** Take files that come with `origin`: the message itself, or one it answers or quotes. */
  public of(origin: string): TakeMedia {
    return (carrier, part) => this.take(carrier, part === undefined ? origin : `${origin} ${part}`);
  }

  private take(carrier: MediaCarrier, origin: string): TakenMedia[] {
    const { photo, live_photo: livePhoto, sticker, animation, audio, document, video } = carrier;
    const { video_note: videoNote, voice } = carrier;
    const taken: TakenMedia[] = [];
    if (livePhoto !== undefined) {
      this.addPhoto(origin, "live photo still", livePhoto.photo ?? []);
      this.add(origin, "live photo video", livePhoto, "live-photo.mp4", "video/mp4");
      taken.push({ kind: "live photo" });
    } else if (photo !== undefined) {
      this.addPhoto(origin, "photo", photo);
      taken.push({ kind: "photo" });
    }
    if (sticker?.is_video) this.add(origin, "sticker", sticker, "sticker.webm", "video/webm");
    else if (sticker?.is_animated) {
      this.add(origin, "sticker", sticker, "sticker.tgs", "application/x-tgsticker");
    } else if (sticker !== undefined) {
      this.add(origin, "sticker", sticker, "sticker.webp", "image/webp");
    }
    if (animation !== undefined) {
      const isGif = mimeTypeOf(animation) === "image/gif";
      this.add(origin, "animation", animation, isGif ? "animation.gif" : "animation.mp4");
      taken.push({ kind: "animation" });
    }
    if (audio !== undefined) {
      const { title } = audio;
      const extension = mimeTypeOf(audio) === "audio/ogg" ? ".ogg" : ".mp3";
      this.add(origin, "audio", audio, `${title ?? "audio"}${extension}`);
      taken.push({ kind: "audio", title });
    }
    // Telegram names an animation as a document too.
    if (document !== undefined && animation === undefined) {
      const { file_name: name } = document;
      this.add(origin, "document", document, "document.bin");
      taken.push({ kind: "document", title: name ? safeFileName(name, "document") : undefined });
    }
    if (video !== undefined) {
      this.add(origin, "video", video, "video.mp4");
      taken.push({ kind: "video" });
    }
    if (videoNote !== undefined) {
      this.add(origin, "video note", videoNote, "video-note.mp4", "video/mp4");
      taken.push({ kind: "video note" });
    }
    if (voice !== undefined) {
      this.add(origin, "voice message", voice, "voice.ogg", "audio/ogg");
      taken.push({ kind: "voice message" });
    }
    return taken;
  }

  /** The largest of the sizes Telegram made of a photo. */
  private addPhoto(origin: string, kind: string, sizes: readonly PhotoSize[]): void {
    const largest = sizes.toSorted((a, b) => a.width * a.height - b.width * b.height).at(-1);
    if (largest !== undefined) this.add(origin, kind, largest, "photo.jpg", "image/jpeg");
  }

  /** `name` and `mimeType` are for a file Telegram gives none of. */
  private add(origin: string, kind: string, file: FileLike, name: string, mimeType?: string): void {
    if (this.#files.has(file.file_unique_id)) return;
    const suggestedName = safeFileName(file.file_name, name);
    this.#files.set(file.file_unique_id, {
      fileId: file.file_id,
      description: `${origin} ${kind}`,
      suggestedName,
      mimeType: file.mime_type ?? mimeType,
      size: file.file_size,
      kind: attachmentKind(kind, mimeTypeOf(file) ?? mimeType, suggestedName),
    });
  }
}

function mimeTypeOf(file: FileLike): string | undefined {
  return file.mime_type?.split(";", 1)[0]?.trim().toLowerCase();
}

/** As an image goes only what agents are shown as one. */
function attachmentKind(
  kind: string,
  mimeType: string | undefined,
  name: string,
): InboundAttachment["kind"] {
  if (kind === "voice message") return "voice";
  const isImage =
    mimeType === undefined
      ? nativeImageExtensions.has(extname(name).toLowerCase())
      : nativeImageMimes.has(mimeType);
  return isImage ? "image" : "file";
}

export function safeFileName(raw: string | undefined, fallback: string): string {
  const base = basename((raw ?? fallback).replaceAll("\\", "/"));
  const cleaned = [...base]
    .map((character) => (character < " " || character === "\u007f" ? "_" : character))
    .join("")
    .trim();
  return cleaned === "" || cleaned === "." || cleaned === ".." ? fallback : cleaned.slice(0, 180);
}
