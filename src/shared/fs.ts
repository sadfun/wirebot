import { constants } from "node:fs";
import {
  type FileHandle,
  mkdir,
  open,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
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

export async function atomicWriteFile(
  path: string,
  contents: string,
  mode: number = 0o600,
): Promise<void> {
  await ensureDirectory(dirname(path));
  const temporaryPath = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const handle = await open(temporaryPath, "wx", mode);
  try {
    try {
      await handle.writeFile(contents, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporaryPath, path);
  } catch (error) {
    // As on a full disk, which what is left behind would keep full.
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

export async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  await atomicWriteFile(path, `${JSON.stringify(value, null, 2)}\n`);
}
