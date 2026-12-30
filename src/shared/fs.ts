import { constants, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import {
  type FileHandle,
  mkdir,
  open,
  readFile,
  readlink,
  realpath,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, relative, sep } from "node:path";

export async function ensureDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

/** Whether `candidate` is `root` itself or a path inside it (no `..` escape). */
export function isPathWithin(root: string, candidate: string): boolean {
  const rootRelative = relative(root, candidate);
  return (
    rootRelative === "" ||
    (rootRelative !== ".." && !rootRelative.startsWith(`..${sep}`) && !isAbsolute(rootRelative))
  );
}

export interface Opened {
  readonly handle: FileHandle;
  /** Where it is, whatever links led to it. */
  readonly real: string;
  /** Leads to it even if another takes its place. */
  readonly path: string;
}

/**
 * Open a file or folder to read it, for as long as `use` takes; undefined when
 * it is not there, or in none of the folders `within`, given by their true
 * paths. An isolated agent could make a link in its own folders to what only
 * Wirebot reaches, and in the moment between a look at a path and its opening
 * too, so where it leads is asked once it is open.
 */
export async function openWithin<T>(
  path: string,
  within: readonly string[] | undefined,
  use: (opened: Opened) => Promise<T>,
): Promise<T | undefined> {
  // Opened for reading alone, a pipe would wait for its writer.
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );
  if (handle === undefined) return undefined;
  try {
    const held = `/proc/self/fd/${handle.fd}`;
    const isLinux = process.platform === "linux";
    const real = isLinux ? await readlink(held) : await realpath(path);
    if (within?.some((folder) => isPathWithin(folder, real)) === false) return undefined;
    return await use({ handle, real, path: isLinux ? held : real });
  } finally {
    await handle.close();
  }
}

/**
 * The file's UTF-8 contents, or undefined when it does not exist. With
 * `noLink` a link is no file: an isolated agent may have made it, to have
 * Wirebot read for it what it cannot.
 */
export async function readFileIfExists(path: string, noLink = false): Promise<string | undefined> {
  const flag = constants.O_RDONLY | (noLink ? constants.O_NOFOLLOW | constants.O_NONBLOCK : 0);
  try {
    return await readFile(path, { encoding: "utf8", flag });
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || (noLink && code === "ELOOP")) return undefined;
    throw error;
  }
}

/** Write a file that people may change since, unless it is there. */
export async function seedFile(path: string, contents: string): Promise<void> {
  await ensureDirectory(dirname(path));
  try {
    await writeFile(path, contents, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/** Replace a file at once or not at all. In place, so that nothing else runs meanwhile: for small files. */
export function atomicWriteFile(path: string, contents: string, mode: number = 0o600): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, contents, { flag: "wx", mode, flush: true });
    renameSync(temporaryPath, path);
  } catch (error) {
    // As on a full disk, which what is left behind would keep full.
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}
