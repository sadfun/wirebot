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

/**
 * Make a folder and have `use` put files in it, by the path it is given: what
 * stands at `path` may be another's by then, such as a link an agent put there
 * to have Wirebot write where the agent itself cannot.
 */
export async function insideNewFolder<T>(
  path: string,
  use: (folder: string) => Promise<T>,
): Promise<T> {
  await mkdir(dirname(path), { recursive: true });
  await mkdir(path);
  return await insideFolder(path, use, constants.O_NOFOLLOW);
}

/** The same in a folder that is there, or where a link at `path` leads: `real` is its true path. */
export async function insideFolder<T>(
  path: string,
  use: (folder: string, real: string) => Promise<T>,
  flags = 0,
): Promise<T> {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | flags);
  try {
    if (process.platform !== "linux") return await use(path, await realpath(path));
    const folder = `/proc/self/fd/${handle.fd}`;
    return await use(folder, await readlink(folder));
  } finally {
    await handle.close();
  }
}

/** Whether `candidate` is `root` itself or a path inside it (no `..` escape). */
export function isPathWithin(root: string, candidate: string): boolean {
  const rootRelative = relative(root, candidate);
  return (
    rootRelative === "" ||
    (rootRelative !== ".." && !rootRelative.startsWith(`..${sep}`) && !isAbsolute(rootRelative))
  );
}

/**
 * Open a file or folder to read it, for as long as `use` takes; undefined when
 * it is not there or, whatever links lead to it, in none of the folders
 * `within`, given by their true paths. `real` is its own.
 */
export async function openWithin<T>(
  path: string,
  within: readonly string[] | undefined,
  use: (handle: FileHandle, real: string) => Promise<T>,
): Promise<T | undefined> {
  const real = await unlessMissing(realpath(path));
  if (real === undefined) return undefined;
  if (within?.some((folder) => isPathWithin(folder, real)) === false) return undefined;
  // Opened for reading alone, a pipe would wait for its writer.
  const handle = await unlessMissing(open(real, constants.O_RDONLY | constants.O_NONBLOCK));
  try {
    return handle && (await use(handle, real));
  } finally {
    await handle?.close();
  }
}

/** The file's UTF-8 contents, or undefined when it does not exist. */
export async function readFileIfExists(path: string): Promise<string | undefined> {
  return await unlessMissing(readFile(path, "utf8"));
}

async function unlessMissing<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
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

/** Replace a file at once or not at all. In place, so that nothing else runs meanwhile. */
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
