import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readlink, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentProfiles } from "../src/agents/profiles.js";
import { shareWithAgent } from "../src/agents/shared.js";
import { ownFolders } from "../src/shared/apart.js";
import { Logger } from "../src/shared/logger.js";

const logger = new Logger("error");
const [profile] = agentProfiles;
if (profile === undefined) throw new Error("There is no agent");
let data = "";

beforeEach(async () => {
  data = await realpath(await mkdtemp(join(tmpdir(), "wirebot-skills-")));
  await Bun.write(join(data, "shared", "skills", "mine", "SKILL.md"), "---\nname: mine\n---\n");
  await mkdir(join(data, "home"));
  for (const own of ownFolders(data)) await mkdir(own);
});
afterEach(async () => await rm(data, { recursive: true, force: true }));

async function share(): Promise<void> {
  if (profile === undefined) return;
  const shared = {
    builtInSkills: undefined,
    skills: join(data, "shared", "skills"),
    instructions: join(data, "shared", "AGENTS.md"),
    closed: ownFolders(data),
  };
  await shareWithAgent(shared, profile, join(data, "home"), logger);
}

test("shared skills are linked into an agent's home, and where its skills folder leads", async () => {
  await share();
  const skill = join(data, "shared", "skills", "mine");
  expect(await readlink(join(data, "home", "skills", "mine"))).toBe(skill);

  const elsewhere = join(data, "dotfiles");
  await mkdir(elsewhere);
  await rm(join(data, "home", "skills"), { recursive: true });
  await symlink(elsewhere, join(data, "home", "skills"));
  await share();
  expect(await readlink(join(elsewhere, "mine"))).toBe(skill);
});

test("nothing is linked into Wirebot's own folders", async () => {
  for (const own of ownFolders(data)) {
    await rm(join(data, "home", "skills"), { recursive: true, force: true });
    await symlink(own, join(data, "home", "skills"));
    await share();
    expect(await readdir(own)).toEqual([]);
  }
});
