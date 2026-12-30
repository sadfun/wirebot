/**
 * Keeps the programs of a workspace to its own files, by the kernel's
 * Landlock, as docker/as-agent keeps all agents from Wirebot: setpriv starts
 * each of them with rules that neither it nor what it starts can shake off.
 * They read the system and change nothing of it, and so have no root rights
 * either, by which one could reach the others through a program all of them
 * run, or listen to what they say on localhost.
 */
import { spawnSync } from "node:child_process";
import { readdir, realpath, stat } from "node:fs/promises";
import { release } from "node:os";
import { join } from "node:path";
import { BridgeError } from "../shared/errors.js";
import { isPathWithin } from "../shared/fs.js";

const setpriv = [
  "/wirebot/boot/ld.so",
  "--library-path",
  "/wirebot/boot",
  "/wirebot/boot/setpriv",
  "--no-new-privs",
  "--inh-caps=-all",
  "--ambient-caps=-all",
];

const readFile = "read-file,execute";
const readFolder = `${readFile},read-dir`;
/** Before Linux 6.2 the kernel cannot withhold `truncate`, by which a program empties a file it cannot open. */
const changeFile = "write-file,truncate";
const changeFiles = "make-reg,remove-file";
const changeFolder = `${changeFiles},remove-dir,make-char,make-dir,make-sock,make-fifo,make-block,make-sym,refer`;

/** Where any program of an ordinary system may write, and one workspace's files would lie open to another. */
const shared: ReadonlySet<string> = new Set(["/tmp", "/dev/shm", "/dev/mqueue"]);

export interface Reach {
  /** Folders with the data of all workspaces, closed but for what is named here. */
  readonly closed: readonly string[];
  /** Folders the workspace's programs may change. */
  readonly own: readonly string[];
  /** One where they may change files alone, so that what is a folder there stays one. */
  readonly files: string;
  /** Folders of the data that they may only read. */
  readonly readable: readonly string[];
}

/** Why programs cannot be isolated here; undefined where they can. */
export function whyNotHere(container: boolean): string | undefined {
  if (!container) return "Isolation works only in Wirebot's Docker image.";
  if (isSupported()) return undefined;
  const [major = 0, minor = 0] = release().split(".").map(Number);
  return major > 6 || (major === 6 && minor >= 2)
    ? "Isolation needs Docker 23 or newer, and Landlock turned on in the host's kernel."
    : `Isolation needs Linux 6.2 or newer. The host has ${release()}: update its kernel.`;
}

/**
 * What to put before a command so that it, and all it starts, reaches of the
 * data only what is named. The folders must be there already.
 */
export async function isolatingCommand(reach: Reach): Promise<readonly string[]> {
  const system = (await entries("/")).filter(
    (path) =>
      path !== "/dev" &&
      !shared.has(path) &&
      !reach.closed.some((folder) => isPathWithin(path, folder)),
  );
  const devices = (await entries("/dev")).filter((path) => !shared.has(path));
  const own = outermost(reach.own);
  const readable = reach.readable.filter(
    (path) => !own.some((folder) => isPathWithin(folder, path)),
  );
  await Promise.all([...own, reach.files, ...readable].map(requireNoLink));
  const rules = [
    ...[...system, ...readable].map(async (path) => await rule(path)),
    ...[...devices, ...own].map(async (path) => await rule(path, changeFolder)),
    rule(reach.files, changeFiles),
  ];
  return withRules(await Promise.all(rules));
}

/** Without the folders that are in another: they need no rule, and an agent could put a link in place of one. */
function outermost(folders: readonly string[]): readonly string[] {
  const all = [...new Set(folders)];
  return all.filter((path) => !all.some((other) => other !== path && isPathWithin(other, path)));
}

/** The rights to a link would be to what it leads to, which may be another workspace's. */
async function requireNoLink(path: string): Promise<void> {
  const real = await realpath(path);
  if (real === path) return;
  throw new BridgeError(
    `${path} is behind a link and leads to ${real}. Isolation needs the folder itself there.`,
    "NO_ISOLATION",
  );
}

/** What starts a command with these rights alone, and without any of root's. */
function withRules(rules: readonly string[]): readonly string[] {
  return [
    ...setpriv,
    "--landlock-access",
    `fs:${readFolder},${changeFile},${changeFolder}`,
    ...rules.flatMap((rule) => ["--landlock-rule", rule]),
  ];
}

/**
 * The rights to a path and all beneath it: to read, and with `changes`, what
 * may be done in a folder, to write. The kernel takes the path as it is at
 * each start of a program, so no agent may be able to put another in its place.
 */
async function rule(path: string, changes?: string): Promise<string> {
  const isFolder = (await stat(path)).isDirectory();
  const rights = [
    isFolder ? readFolder : readFile,
    ...(changes === undefined ? [] : [changeFile, ...(isFolder ? [changes] : [])]),
  ];
  return `path-beneath:${rights.join(",")}:${path}`;
}

/** What is in a folder, without the links, which lead to what has a rule of its own. */
async function entries(folder: string): Promise<readonly string[]> {
  return (await readdir(folder, { withFileTypes: true }))
    .filter((entry) => !entry.isSymbolicLink())
    .map((entry) => join(folder, entry.name));
}

let supported: boolean | undefined;

/** Whether the kernel can withhold all of these rights, and Docker lets it: known only by trying. */
function isSupported(): boolean {
  const [program = "", ...options] = withRules([`path-beneath:${readFolder}:/wirebot`]);
  supported ??= spawnSync(program, [...options, "/wirebot/boot/true"]).status === 0;
  return supported;
}
