/**
 * The files a message delivers, copied aside as they are when it goes: an
 * agent may change or remove its own while the messenger takes them.
 */
import { createWriteStream } from "node:fs";
import { type FileHandle, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import type { LostFile, OutboundAttachment } from "../core/channel.js";
import { openWithin } from "../shared/fs.js";

export interface OutgoingFiles {
  /** The workspace, which attached files live in, unless they are temporary ones. */
  readonly workspace: string;
  /** Files the agent attached, as paths from the workspace. */
  readonly attached: readonly string[];
  /** Files the turn generated, such as the images in its reply, wherever they are. */
  readonly generated?: readonly string[];
}

interface StagedFiles {
  readonly files: readonly OutboundAttachment[];
  /** Which files could not go, and why; undefined when all could. */
  readonly unattached: string | undefined;
}

/** Which files the messenger did not take, as the agent is told; undefined when it took all. */
export function lostText(lost: readonly LostFile[]): string | undefined {
  if (lost.length === 0) return undefined;
  return lost
    .map(
      ({ filename, reason }) =>
        `Could not attach ${filename}${reason === undefined ? "" : `: ${reason}`}.`,
    )
    .join(" ");
}

/** The names of the files that went. */
export function delivered(
  files: readonly OutboundAttachment[],
  lost: readonly LostFile[],
): readonly string[] {
  return files
    .map(({ filename }) => filename)
    .filter((filename) => !lost.some((file) => file.filename === filename));
}

/** Copy the files a message delivers into `directory`, each once. */
export async function stageFiles(outgoing: OutgoingFiles, directory: string): Promise<StagedFiles> {
  const generated = outgoing.generated ?? [];
  if (generated.length === 0 && outgoing.attached.length === 0) {
    return { files: [], unattached: undefined };
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // A read-only session can write its files in the temporary folder alone.
  const places = await Promise.all(
    [outgoing.workspace, tmpdir()].map(async (folder) => await realpath(folder)),
  );
  const files: OutboundAttachment[] = [];
  const unavailable = new Set<string>();
  const seen = new Set<string>();
  const stage = async (path: string, within?: readonly string[]): Promise<void> => {
    const filename = attachmentName(path);
    const isStaged = await openWithin(path, within, async (handle, real) => {
      if (seen.has(real)) return true;
      const number = String(files.length + 1).padStart(2, "0");
      const copy = join(directory, `${number}-${filename}`);
      const size = await copied(handle, copy);
      if (size === undefined) return false;
      seen.add(real);
      files.push({ path: copy, filename, size });
      return true;
    }).catch(() => false);
    if (isStaged !== true) unavailable.add(filename);
  };
  for (const path of generated) await stage(path);
  for (const path of outgoing.attached) await stage(resolve(outgoing.workspace, path), places);
  const unattached =
    unavailable.size === 0
      ? undefined
      : `Could not attach ${[...unavailable].join(", ")}: there is no such file in the workspace or ${tmpdir()}, and only files there attach.`;
  return { files, unattached };
}

/** Copy a regular file, and tell the copy's size; anything else, or a file that cannot be read, is not copied. */
async function copied(source: FileHandle, destination: string): Promise<number | undefined> {
  try {
    if (!(await source.stat()).isFile()) return undefined;
    const copy = createWriteStream(destination, { flags: "wx", mode: 0o600 });
    await pipeline(source.createReadStream({ autoClose: false }), copy);
    return copy.bytesWritten;
  } catch {
    await rm(destination, { force: true }).catch(() => undefined);
    return undefined;
  }
}

function attachmentName(path: string): string {
  return basename(path).replace(/[\r\n]/gu, "_") || "attachment";
}
