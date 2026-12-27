/**
 * Installs the agents' ACP adapters exactly as `agents/bun.lock` pins them,
 * and says how to start each one. The container image installs them at
 * build time (`WIREBOT_AGENTS_DIR`); elsewhere Wirebot installs them into its
 * toolchains directory on first start, running itself as Bun to do it.
 */
import { createHash } from "node:crypto";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "../../agents/bun.lock" with { type: "text" };
import manifest from "../../agents/package.json";
import type { AgentCommand } from "../acp/process.js";
import { externalProcessEnvironment } from "../shared/environment.js";
import { ensureDirectory, readFileIfExists } from "../shared/fs.js";
import type { Logger } from "../shared/logger.js";
import { runCommand } from "../shared/process.js";
import type { AgentProfile } from "./profiles.js";

const completeMarker = ".wirebot-installed";

/** The directory holding the adapters' `node_modules`, installing them if needed. */
export async function installAgents(toolchains: string, logger: Logger): Promise<string> {
  const version = createHash("sha256")
    .update(JSON.stringify(manifest))
    .update(lockfile)
    .digest("hex")
    .slice(0, 16);
  const root = join(toolchains, "agents");
  const directory = join(root, version);
  if ((await readFileIfExists(join(directory, completeMarker))) !== undefined) return directory;

  logger.info("Installing the agents' ACP adapters", { directory });
  await rm(directory, { recursive: true, force: true });
  await ensureDirectory(directory);
  await writeFile(join(directory, "package.json"), JSON.stringify(manifest, null, 2));
  await writeFile(join(directory, "bun.lock"), lockfile);
  await runCommand(process.execPath, ["install", "--frozen-lockfile", "--production"], {
    cwd: directory,
    env: bunEnvironment(),
  });
  await writeFile(join(directory, completeMarker), `${new Date().toISOString()}\n`);
  await removeOtherVersions(root, version);
  return directory;
}

/**
 * How to start a profile's adapter from an installed agents directory, with
 * `environment` added to what it inherits.
 */
export async function agentCommand(
  agents: string,
  profile: AgentProfile,
  home: string,
  workspace: string,
  container: boolean,
  environment: Readonly<Record<string, string>>,
): Promise<AgentCommand> {
  const packageDirectory = join(agents, "node_modules", profile.adapter);
  const packageJson = JSON.parse(
    await readFile(join(packageDirectory, "package.json"), "utf8"),
  ) as {
    readonly bin?: string | Readonly<Record<string, string>>;
  };
  const bin =
    typeof packageJson.bin === "string" ? packageJson.bin : Object.values(packageJson.bin ?? {})[0];
  if (bin === undefined) throw new Error(`${profile.adapter} has no executable.`);
  const env = bunEnvironment({ ...environment, [profile.home.variable]: home });
  for (const [key, value] of Object.entries(profile.env?.(container) ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  // The container's Wirebot is started by a loader of its own, which is then its execPath.
  const bun = container ? "wirebot" : process.execPath;
  return { command: bun, args: [join(packageDirectory, bin)], env, cwd: workspace };
}

/** A compiled Wirebot acts as the Bun runtime when `BUN_BE_BUN` is set; plain Bun ignores it. */
function bunEnvironment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return externalProcessEnvironment({ ...overrides, BUN_BE_BUN: "1" });
}

async function removeOtherVersions(root: string, keep: string): Promise<void> {
  for (const entry of await readdir(root)) {
    if (entry !== keep) await rm(join(root, entry), { recursive: true, force: true });
  }
}
