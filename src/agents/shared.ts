/**
 * Skills configured once and seen by every agent: Wirebot keeps one copy and
 * links it into the place each agent reads its own, so each agent loads them
 * its native way. Links never replace an agent's own skill. The shared
 * instructions go to the agents with each session instead, over ACP: an
 * agent's own instructions file is left to it.
 */
import { lstat, readdir, readlink, realpath, rm, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { ensureDirectory, isPathWithin, readFileIfExists } from "../shared/fs.js";
import type { Logger } from "../shared/logger.js";
import type { AgentProfile } from "./profiles.js";

/** Whose a skill is: Wirebot's, the workspace's, or another workspace's, which this one has too. */
export type SkillOrigin = "built-in" | "own" | "other";

export interface SkillFolder {
  readonly origin: SkillOrigin;
  readonly path: string;
  /** Which of its skills are taken, by name; all when undefined. */
  readonly taken?: readonly string[];
}

export interface SharedResources {
  /** Where the skills are now: of two of the same name, the first folder's is the one. */
  readonly skills: readonly SkillFolder[];
  /** Whether a link leads to a workspace's skill, which may be taken no longer, or gone with its workspace. */
  readonly isWorkspaceSkill: (path: string) => boolean;
  /** The user's instructions for every agent, in one file. */
  readonly instructions: string;
}

export interface SharedSkill {
  readonly name: string;
  readonly description: string;
  readonly origin: SkillOrigin;
  /** Its own folder, by its true path. */
  readonly folder: string;
}

/** The skills every agent sees, as `shareWithAgent` links them. */
export async function sharedSkills(shared: SharedResources): Promise<readonly SharedSkill[]> {
  const skills: SharedSkill[] = [];
  for (const [name, { origin, path }] of await skillFolders(shared)) {
    const folder = join(await realpath(path), name);
    const text = (await readFileIfExists(join(folder, "SKILL.md"))) ?? "";
    skills.push({ name, description: frontmatterField(text, "description"), origin, folder });
  }
  return skills.sort((left, right) => left.name.localeCompare(right.name));
}

/** Link the skills into an agent's home, and take away the links that are no longer wanted. */
export async function shareWithAgent(
  shared: SharedResources,
  profile: AgentProfile,
  home: string,
  logger: Logger,
): Promise<void> {
  const target = join(home, profile.skills);
  await ensureDirectory(target);
  const wanted = new Map<string, string>();
  for (const [name, folder] of await skillFolders(shared))
    wanted.set(name, join(folder.path, name));
  await linkSkills(shared, wanted, target, logger);
}

async function linkSkills(
  shared: SharedResources,
  wanted: Map<string, string>,
  target: string,
  logger: Logger,
): Promise<void> {
  const folders = shared.skills;
  for (const entry of await readdir(target)) {
    const path = join(target, entry);
    const link = await linkTarget(path);
    const ours =
      link !== undefined &&
      (shared.isWorkspaceSkill(link) || folders.some(({ path }) => isPathWithin(path, link)));
    if (ours && wanted.get(entry) !== link) await rm(path, { force: true });
    if (!ours && wanted.has(entry)) {
      logger.warn("An agent's own skill shadows a shared one", { skill: entry });
      wanted.delete(entry);
    }
  }
  for (const [name, source] of wanted) {
    const path = join(target, name);
    if ((await linkTarget(path)) !== source) await symlink(source, path, "dir");
  }
}

/** Each shared skill's name, and the folder it is in. */
async function skillFolders(shared: SharedResources): Promise<ReadonlyMap<string, SkillFolder>> {
  const folders = new Map<string, SkillFolder>();
  for (const folder of shared.skills) {
    for (const name of await skillNames(folder)) if (!folders.has(name)) folders.set(name, folder);
  }
  return folders;
}

async function skillNames({ path, taken }: SkillFolder): Promise<readonly string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    if (taken?.includes(entry.name) === false) continue;
    if (await isFile(join(path, entry.name, "SKILL.md"))) names.push(entry.name);
  }
  return names;
}

function frontmatterField(markdown: string, field: string): string {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(markdown)?.[1] ?? "";
  const line = frontmatter.split(/\r?\n/u).find((candidate) => candidate.startsWith(`${field}:`));
  return (
    line
      ?.slice(field.length + 1)
      .trim()
      .replace(/^["']|["']$/gu, "") ?? ""
  );
}

async function isFile(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined))?.isFile() === true;
}

/** Where a symlink points; undefined for anything else, including a missing path. */
async function linkTarget(path: string): Promise<string | undefined> {
  const stat = await lstat(path).catch(() => undefined);
  return stat?.isSymbolicLink() === true ? await readlink(path) : undefined;
}
