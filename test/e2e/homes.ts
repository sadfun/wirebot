/**
 * The suite runs the agents as you: with their own homes on this computer
 * (~/.claude, ~/.codex), where your subscriptions are signed in. A copy of a
 * sign-in would fork its refresh token and sign one of the copies out, so the
 * homes are used in place, and what Wirebot changes in them is put back. Two
 * runs at once would each put back what the other changed: run one at a time.
 */
import { lstat, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { agentProfiles } from "../../src/agents/profiles.js";

/** Variables the suite's own harness may have set, which must not reach the agents. */
const foreign = /^(CLAUDE|T3|CODEX_|ANTHROPIC_|OPENAI_|MCP_)/u;

const defaultHomes: Readonly<Record<string, string>> = {
  codex: join(homedir(), ".codex"),
  claude: join(homedir(), ".claude"),
};

export interface BorrowedHomes {
  restore(): Promise<void>;
}

/** Point the agents at their own homes and remember what is there now. */
export async function borrowHomes(): Promise<BorrowedHomes> {
  await lock();
  for (const key of Object.keys(process.env)) {
    if (foreign.test(key)) delete process.env[key];
  }
  const restores: (() => Promise<void>)[] = [];
  for (const profile of agentProfiles) {
    const home = defaultHomes[profile.id];
    if (home === undefined) throw new Error(`No default home for ${profile.id}.`);
    process.env[profile.home.variable] = home;
    restores.push(
      await keepPath(join(home, "config.toml")),
      await keepPath(join(home, "settings.json")),
      await keepPath(join(home, profile.instructions)),
      await keepEntries(join(home, profile.skills)),
    );
  }
  const restore = async (): Promise<void> => {
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    for (const step of restores.splice(0)) await step();
    await rm(lockPath, { force: true });
  };
  // An interrupted run skips the suite's cleanup; the homes are yours, so put them back anyway.
  const interrupted = (signal: NodeJS.Signals): void => {
    void restore().finally(() => process.kill(process.pid, signal));
  };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  return { restore };
}

const lockPath = join(tmpdir(), "wirebot-e2e-homes.lock");

/** Refuse to run beside another run, unless that one is gone. */
async function lock(): Promise<void> {
  const holder = Number(await readFile(lockPath, "utf8").catch(() => "0"));
  if (holder > 0 && holder !== process.pid && alive(holder)) {
    throw new Error(`Another end-to-end run (process ${holder}) is using the agents' homes.`);
  }
  await writeFile(lockPath, String(process.pid));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Put a file back as it was: its contents, the link it was, or nothing. */
async function keepPath(path: string): Promise<() => Promise<void>> {
  const before = await snapshot(path);
  return async () => {
    const now = await snapshot(path);
    if (now.link === before.link && now.contents === before.contents) return;
    await rm(path, { force: true });
    if (before.link !== undefined) await symlink(before.link, path);
    else if (before.contents !== undefined) await writeFile(path, before.contents);
  };
}

async function snapshot(
  path: string,
): Promise<{ readonly link?: string | undefined; readonly contents?: string | undefined }> {
  const stat = await lstat(path).catch(() => undefined);
  if (stat?.isSymbolicLink() === true) return { link: await readlink(path) };
  if (stat?.isFile() === true) return { contents: await readFile(path, "utf8") };
  return {};
}

/** Remove the links Wirebot adds to a directory; leave what was there. */
async function keepEntries(directory: string): Promise<() => Promise<void>> {
  const before = new Set(await readdir(directory).catch(() => []));
  return async () => {
    for (const entry of await readdir(directory).catch(() => [])) {
      const path = join(directory, entry);
      if (!before.has(entry) && (await isLink(path))) await rm(path);
    }
  };
}

async function isLink(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => undefined))?.isSymbolicLink() === true;
}
