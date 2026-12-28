/**
 * The files a message delivers, copied aside as they are when it goes: an
 * agent may change or remove its own while the messenger takes them.
 */
import { createWriteStream } from "node:fs";
import { mkdir, open, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import type { LostFile, OutboundAttachment } from "../core/channel.js";
import { isPathWithin } from "../shared/fs.js";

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
  /** Names of the files that could not go: missing, not a file, or neither in the workspace nor temporary. */
  readonly unavailable: readonly string[];
}

/** Which files could not go, and why; undefined when all could. */
export function unattachedText(unavailable: readonly string[]): string | undefined {
  if (unavailable.length === 0) return undefined;
  return `Could not attach ${unavailable.join(", ")}: there is no such file in the workspace or ${tmpdir()}, and only files there attach.`;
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
    return { files: [], unavailable: [] };
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const workspace = await realpath(outgoing.workspace);
  // A read-only session can write its files nowhere else.
  const places = [workspace, await realpath(tmpdir())];
  const files: OutboundAttachment[] = [];
  const unavailable = new Set<string>();
  const seen = new Set<string>();
  const stage = async (path: string, confined: boolean): Promise<void> => {
    const filename = attachmentName(path);
    const source = await realpath(path).catch(() => undefined);
    if (source !== undefined && seen.has(source)) return;
    const number = String(files.length + 1).padStart(2, "0");
    const copy = join(directory, `${number}-${filename}`);
    if (
      source === undefined ||
      (confined && !places.some((place) => isPathWithin(place, source))) ||
      !(await copied(source, copy))
    ) {
      unavailable.add(filename);
      return;
    }
    seen.add(source);
    files.push({ path: copy, filename });
  };
  for (const path of generated) await stage(path, false);
  for (const path of outgoing.attached) await stage(resolve(workspace, path), true);
  return { files, unavailable: [...unavailable] };
}

/** Copy a regular file; anything else, or a file that cannot be read, is not copied. */
async function copied(source: string, destination: string): Promise<boolean> {
  // Asked first: opening a pipe would wait for its writer.
  if ((await stat(source).catch(() => undefined))?.isFile() !== true) return false;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(source, "r");
    await pipeline(
      handle.createReadStream({ autoClose: false }),
      createWriteStream(destination, { flags: "wx", mode: 0o600 }),
    );
    return true;
  } catch {
    await rm(destination, { force: true }).catch(() => undefined);
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function attachmentName(path: string): string {
  return basename(path).replace(/[\r\n]/gu, "_") || "attachment";
}
