/**
 * Where a workspace keeps its files, and what its programs are told of them.
 * The main one has the data folder itself, as Wirebot had before there were
 * others, and each other one a folder of the same shape in `workspaces/`.
 */
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentProfile } from "../agents/profiles.js";
import type { SharedResources } from "../agents/shared.js";
import type { AppConfig, Messengers } from "../config/env.js";
import type { WorkspacePlace } from "../conversation/context.js";
import { apiPorts } from "../native/apis.js";
import { seedFile } from "../shared/fs.js";
import { mainWorkspaceId, type StoredWorkspace } from "./store.js";

export interface WorkspaceConfig extends AppConfig {
  readonly id: string;
  /** What agents are told of it. */
  readonly place: WorkspacePlace;
  readonly agentHome: (profile: AgentProfile) => string;
  /** Its agents' processes stay once they have started: the main one's do, for a quick answer. */
  readonly agentsStay: boolean;
  /** The skills and instructions its agents share. */
  readonly shared: SharedResources;
  /** Variables its programs get besides the messengers' APIs. */
  readonly environment: Readonly<Record<string, string>>;
}

export interface WorkspaceSetup {
  /** The workspace as it is stored now: its name and skills change while it runs. */
  readonly stored: () => StoredWorkspace;
  readonly messengers: Messengers;
}

/** How to run a workspace, its folders made. */
export async function workspaceConfig(
  base: AppConfig,
  setup: WorkspaceSetup,
): Promise<WorkspaceConfig> {
  const { stored, messengers } = setup;
  const { id, slot } = stored();
  const isMain = id === mainWorkspaceId;
  const data = workspaceFolder(base, id);
  const home = isMain ? homedir() : join(data, "home");
  const config: AppConfig = {
    ...base,
    ...messengers,
    dataDirectory: data,
    workspace: isMain ? base.workspace : join(data, "workspace"),
    apiPort: base.apiPort + slot * apiPorts,
  };
  if (!isMain) await prepareHome(home);
  // The last on the path: Wirebot finds programs of its own by it, which no agent may put others before.
  const path = `${process.env.PATH ?? ""}:${join(home, ".local", "bin")}`;
  return {
    ...config,
    id,
    place: {
      get name() {
        return isMain ? undefined : stored().name;
      },
      folder: data,
    },
    agentHome: (profile) => agentHome(profile, data, isMain),
    agentsStay: isMain,
    shared: {
      skills: [
        ...builtInSkills(base),
        { origin: "own", path: join(data, "shared", "skills") },
        {
          origin: "main",
          path: join(base.dataDirectory, "shared", "skills"),
          taken: () => stored().skills,
        },
      ],
      instructions: join(data, "shared", "AGENTS.md"),
    },
    environment: {
      ...(isMain ? {} : { HOME: home, GIT_SSH_COMMAND: "ssh -F ~/.ssh/config" }),
      PATH: path,
    },
  };
}

/** The folder with everything of a workspace. */
export function workspaceFolder({ dataDirectory }: AppConfig, id: string): string {
  return id === mainWorkspaceId ? dataDirectory : join(dataDirectory, "workspaces", id);
}

/** Wirebot's own skills come with the image or the source checkout; a compiled binary has none. */
function builtInSkills({ skillsDirectory }: AppConfig): SharedResources["skills"] {
  const path =
    skillsDirectory ??
    (typeof WIREBOT_COMPILED === "undefined"
      ? fileURLToPath(new URL("../../capabilities/skills", import.meta.url))
      : undefined);
  return path === undefined ? [] : [{ origin: "built-in", path }];
}

/** In the workspace's data, unless the environment names another place for the main one's. */
function agentHome({ home }: AgentProfile, data: string, isMain: boolean): string {
  const named = isMain ? process.env[home.variable] : undefined;
  return resolve(named ?? join(data, home.directory));
}

/**
 * The home of a workspace that is not the main one. ssh takes the home from
 * the system's list of users and not from HOME, and all agents are one user:
 * its settings here name the workspace's own keys.
 */
async function prepareHome(home: string): Promise<void> {
  const ssh = join(home, ".ssh");
  // One that is there already is the agents', who may have put a link in its place.
  if ((await mkdir(ssh, { recursive: true, mode: 0o700 })) === undefined) return;
  const settings = `# Put hosts with settings of their own above this one: ssh takes the first value it finds.
Host *
  IdentityFile "${ssh}/id_ed25519"
  IdentityFile "${ssh}/id_rsa"
  UserKnownHostsFile "${ssh}/known_hosts"
`;
  await seedFile(join(ssh, "config"), settings);
}
