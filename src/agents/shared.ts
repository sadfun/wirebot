/**
 * Skills configured once and seen by every agent: Wirebot keeps one copy and
 * links it into the place each agent reads its own, so each agent loads them
 * its native way. Links never replace an agent's own skill. The shared
 * instructions go to the agents with each session instead, over ACP: an
 * agent's own instructions file is left to it.
 */
import { lstat, readdir, readlink, realpath, rm, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "../config/env.js";
import { ensureDirectory, isPathWithin, readFileIfExists } from "../shared/fs.js";
import type { Logger } from "../shared/logger.js";
import type { AgentProfile } from "./profiles.js";

export interface SharedResources {
  /** Skills that come with Wirebot; they win over a user's skill of the same name. */
  readonly builtInSkills: string | undefined;
  /** The user's skills. */
  readonly skills: string;
  /** The user's instructions for every agent, in one file. */
  readonly instructions: string;
}

export interface SharedSkill {
  readonly name: string;
  readonly description: string;
  readonly builtIn: boolean;
  /** Its own folder, by its true path. */
  readonly folder: string;
}

/** Wirebot's own skills come with the image or the source checkout; a compiled binary has none. */
export function sharedResources({ dataDirectory, skillsDirectory }: AppConfig): SharedResources {
  const checkout = (): string =>
    fileURLToPath(new URL("../../capabilities/skills", import.meta.url));
  return {
    builtInSkills:
      skillsDirectory ?? (typeof WIREBOT_COMPILED === "undefined" ? checkout() : undefined),
    skills: join(dataDirectory, "shared", "skills"),
    instructions: join(dataDirectory, "shared", "AGENTS.md"),
  };
}

/** The skills every agent sees, as `shareWithAgent` links them. */
export async function sharedSkills(shared: SharedResources): Promise<readonly SharedSkill[]> {
  const skills = new Map<string, SharedSkill>();
  for (const source of skillSources(shared)) {
    for (const name of await skillNames(source)) {
      if (skills.has(name)) continue;
      const folder = join(await realpath(source), name);
      const text = (await readFileIfExists(join(folder, "SKILL.md"))) ?? "";
      const description = frontmatterField(text, "description");
      skills.set(name, { name, description, builtIn: source === shared.builtInSkills, folder });
    }
  }
  return [...skills.values()].sort((left, right) => left.name.localeCompare(right.name));
}

export async function shareWithAgent(
  shared: SharedResources,
  profile: AgentProfile,
  home: string,
  logger: Logger,
): Promise<void> {
  await ensureDirectory(shared.skills);
  await linkSkills(skillSources(shared), join(home, profile.skills), logger);
}

async function linkSkills(
  sources: readonly string[],
  target: string,
  logger: Logger,
): Promise<void> {
  await ensureDirectory(target);
  const wanted = new Map<string, string>();
  for (const source of sources) {
    for (const name of await skillNames(source)) {
      if (!wanted.has(name)) wanted.set(name, join(source, name));
    }
  }
  for (const entry of await readdir(target)) {
    const path = join(target, entry);
    const link = await linkTarget(path);
    const ours = link !== undefined && sources.some((source) => isPathWithin(source, link));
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

async function skillNames(source: string): Promise<readonly string[]> {
  const entries = await readdir(source, { withFileTypes: true }).catch(() => []);
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    if (await isFile(join(source, entry.name, "SKILL.md"))) names.push(entry.name);
  }
  return names;
}

function skillSources(shared: SharedResources): readonly string[] {
  return shared.builtInSkills === undefined
    ? [shared.skills]
    : [shared.builtInSkills, shared.skills];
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
