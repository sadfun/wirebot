/**
 * Skills configured once and seen by every agent: Wirebot keeps one copy and
 * links it into the place each agent reads its own, so each agent loads them
 * its native way. Links never replace an agent's own skill. The shared
 * instructions go to the agents with each session instead, over ACP: an
 * agent's own instructions file is left to it.
 */
import { lstatSync, readdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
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
  const skills = [...(await skillFolders(shared))].map(
    async ([name, path]): Promise<SharedSkill> => {
      const folder = await realpath(path);
      const text = (await readFileIfExists(join(folder, "SKILL.md"))) ?? "";
      const builtIn = path.startsWith(`${shared.builtInSkills}/`);
      return { name, description: frontmatterField(text, "description"), builtIn, folder };
    },
  );
  return (await Promise.all(skills)).sort((left, right) => left.name.localeCompare(right.name));
}

/** Link the shared skills into an agent's home, where it reads its own. */
export async function shareWithAgent(
  shared: SharedResources,
  profile: AgentProfile,
  home: string,
  logger: Logger,
): Promise<void> {
  const target = join(home, profile.skills);
  await ensureDirectory(shared.skills);
  await ensureDirectory(target);
  const wanted = await skillFolders(shared);
  const sources = skillSources(shared);
  // In one go: sessions that open together link the same skills.
  for (const entry of readdirSync(target)) {
    const link = linkTarget(join(target, entry));
    const ours = link !== undefined && sources.some((source) => isPathWithin(source, link));
    if (ours && wanted.get(entry) !== link) rmSync(join(target, entry), { force: true });
    if (!ours && wanted.has(entry)) {
      logger.warn("An agent's own skill shadows a shared one", { skill: entry });
      wanted.delete(entry);
    }
  }
  for (const [name, folder] of wanted) {
    const path = join(target, name);
    if (linkTarget(path) !== folder) symlinkSync(folder, path, "dir");
  }
}

/** Each skill's folder, by its name: Wirebot's own wins over the user's. */
async function skillFolders(shared: SharedResources): Promise<Map<string, string>> {
  const folders = new Map<string, string>();
  for (const source of skillSources(shared)) {
    for (const name of await skillNames(source)) {
      if (!folders.has(name)) folders.set(name, join(source, name));
    }
  }
  return folders;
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
function linkTarget(path: string): string | undefined {
  const found = lstatSync(path, { throwIfNoEntry: false });
  return found?.isSymbolicLink() === true ? readlinkSync(path) : undefined;
}
