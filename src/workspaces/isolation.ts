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
const changeFolder =
  "remove-dir,remove-file,make-char,make-dir,make-reg,make-sock,make-fifo,make-block,make-sym,refer";

/** Where any program of an ordinary system may write, and one workspace's files would lie open to another. */
const shared: ReadonlySet<string> = new Set(["/tmp", "/dev/shm", "/dev/mqueue"]);

export interface Reach {
  /** Folders with the data of all workspaces, closed but for what is named here. */
  readonly closed: readonly string[];
  /** Folders the workspace's programs may change. */
  readonly own: readonly string[];
  /** Folders of the data that they may only read. */
  readonly readable: readonly string[];
}

/** Why workspaces cannot be isolated here; undefined where they can. */
export function whyNotIsolated(container: boolean): string | undefined {
  if (!container) return "Isolation works only in Wirebot's Docker image.";
  if (fileChanges() === undefined) return "Isolation needs Linux 5.19 and Docker 23, or newer.";
  return undefined;
}

/**
 * What to put before a command so that it, and all it starts, reaches of the
 * data only what is named. The folders must be there already.
 */
export async function isolatingCommand(
  reach: Reach,
  container: boolean,
): Promise<readonly string[]> {
  const why = whyNotIsolated(container);
  const change = why === undefined ? fileChanges() : undefined;
  if (change === undefined) {
    const way = "Set WIREBOT_ISOLATION=off to run the workspaces without it.";
    throw new BridgeError(`${why} ${way}`, "NO_ISOLATION");
  }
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
  await Promise.all([...own, ...readable].map(requireNoLink));
  const rules = [
    ...[...system, ...readable].map(async (path) => await rule(path)),
    ...[...devices, ...own].map(async (path) => await rule(path, change)),
  ];
  return withRules(change, await Promise.all(rules));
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
function withRules(change: string, rules: readonly string[]): readonly string[] {
  return [
    ...setpriv,
    "--landlock-access",
    `fs:${readFolder},${change},${changeFolder}`,
    ...rules.flatMap((rule) => ["--landlock-rule", rule]),
  ];
}

/** The rights to a path and all beneath it: to read, and with `change` to change too. */
async function rule(path: string, change?: string): Promise<string> {
  const isFolder = (await stat(path)).isDirectory();
  const rights = [
    isFolder ? readFolder : readFile,
    ...(change === undefined ? [] : [change, ...(isFolder ? [changeFolder] : [])]),
  ];
  return `path-beneath:${rights.join(",")}:${path}`;
}

/** What is in a folder, without the links, which lead to what has a rule of its own. */
async function entries(folder: string): Promise<readonly string[]> {
  return (await readdir(folder, { withFileTypes: true }))
    .filter((entry) => !entry.isSymbolicLink())
    .map((entry) => join(folder, entry.name));
}

let known: { readonly change: string | undefined } | undefined;

/** The rights to change a file that the kernel can withhold: before Linux 6.2 it cannot forbid truncation. */
function fileChanges(): string | undefined {
  known ??= {
    change: ["write-file,truncate", "write-file"].find((change) => {
      const [program = "", ...options] = withRules(change, [`path-beneath:${readFolder}:/wirebot`]);
      return spawnSync(program, [...options, "/wirebot/boot/true"]).status === 0;
    }),
  };
  return known.change;
}
