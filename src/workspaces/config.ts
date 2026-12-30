/**
 * Where a workspace keeps its files, and what its programs are told of them.
 * The main one has the data folder itself, as Wirebot had before there were
 * others, and each other one a folder of the same shape in `workspaces/`.
 */
import { existsSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type AgentProfile, agentProfiles } from "../agents/profiles.js";
import type { SharedResources } from "../agents/shared.js";
import type { AppConfig, Messengers } from "../config/env.js";
import type { WorkspacePlace } from "../conversation/context.js";
import { apiPorts, eventsDirectory } from "../native/apis.js";
import { BridgeError } from "../shared/errors.js";
import { ensureDirectory, isPathWithin, seedFile } from "../shared/fs.js";
import { isolatingCommand, whyNotHere } from "./isolation.js";
import { mainWorkspaceId, type StoredWorkspace } from "./store.js";

export interface WorkspaceConfig extends AppConfig {
  readonly id: string;
  /** What agents are told of it. */
  readonly place: WorkspacePlace;
  /** Where the files that people send are saved. */
  readonly attachments: string;
  readonly agentHome: (profile: AgentProfile) => string;
  /** Its agents' processes stay once they have started: the main one's do, for a quick answer. */
  readonly agentsStay: boolean;
  /** The skills and instructions its agents share. */
  readonly shared: SharedResources;
  /** What its programs are started with to keep them to its files; empty when it is not isolated. */
  readonly isolating: readonly string[];
  /** Variables its programs get besides the messengers' APIs. */
  readonly environment: Readonly<Record<string, string>>;
}

export interface WorkspaceSetup {
  /** The workspace as it is stored now: its name and skills change while it runs. */
  readonly stored: () => StoredWorkspace;
  readonly messengers: Messengers;
  readonly isolated: boolean;
}

/** How to run a workspace, its folders made. */
export async function workspaceConfig(
  base: AppConfig,
  setup: WorkspaceSetup,
): Promise<WorkspaceConfig> {
  const { stored, messengers, isolated } = setup;
  const { id, slot } = stored();
  const isMain = id === mainWorkspaceId;
  const data = workspaceFolder(base, id);
  const home = isMain ? homedir() : join(data, "home");
  const temporary = isolated ? ownTemporary(id) : tmpdir();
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
  const library = join(base.dataDirectory, "shared", "skills");
  return {
    ...config,
    id,
    place: {
      get name() {
        return isMain ? undefined : stored().name;
      },
      folder: data,
      temporary,
      isolated,
    },
    // Wirebot reads them for the agents: an isolated one could put a link in place of one.
    attachments: isolated ? receivedFiles(data) : join(config.workspace, ".wirebot", "attachments"),
    agentHome: (profile) => agentHome(profile, data, isMain),
    agentsStay: isMain,
    shared: {
      skills: [
        ...builtInSkills(base),
        { origin: "own", path: join(data, "shared", "skills") },
        { origin: "main", path: library, taken: () => stored().skills },
      ],
      instructions: join(data, "shared", "AGENTS.md"),
      isolated,
    },
    isolating: isolated ? await isolation(base, config, { isMain, home, temporary, library }) : [],
    environment: {
      ...(isMain ? {} : { HOME: home, GIT_SSH_COMMAND: "ssh -F ~/.ssh/config" }),
      PATH: path,
      ...(isolated ? { TMPDIR: temporary, CLAUDE_CODE_TMPDIR: temporary } : {}),
    },
  };
}

/** The folder with everything of a workspace. */
export function workspaceFolder(base: AppConfig, id: string): string {
  return id === mainWorkspaceId ? base.dataDirectory : join(othersFolder(base), id);
}

function othersFolder({ dataDirectory }: AppConfig): string {
  return join(dataDirectory, "workspaces");
}

/** Why the workspaces cannot be isolated; undefined where they can. */
export function whyNotIsolated(base: AppConfig): string | undefined {
  // The main one's programs may change all that is in its folders.
  const over = workFolders(base, true).find((folder) => isPathWithin(folder, othersFolder(base)));
  if (over === undefined) return whyNotHere(base.container);
  return `The main workspace works in ${over}, which has the files of the others in it. Isolation needs it to work in another folder.`;
}

/** The temporary files of an isolated workspace, which has no other place for them. */
export function ownTemporary(id: string): string {
  return join(tmpdir(), "wirebot-workspaces", id);
}

/** The files people send to an isolated workspace, which its agents may only read. */
function receivedFiles(data: string): string {
  return join(data, "attachments");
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

async function isolation(
  base: AppConfig,
  config: AppConfig,
  places: {
    readonly isMain: boolean;
    readonly home: string;
    readonly temporary: string;
    readonly library: string;
  },
): Promise<readonly string[]> {
  const why = whyNotIsolated(base);
  if (why !== undefined) {
    const way = "Set WIREBOT_ISOLATION=off to run the workspaces without it.";
    throw new BridgeError(`${why} ${way}`, "NO_ISOLATION");
  }
  const { isMain, home, temporary, library } = places;
  const data = config.dataDirectory;
  // The main one's skills are the others' to read: their folder is not to be put another for.
  const files = join(data, "shared");
  const own = [
    ...workFolders(config, isMain),
    home,
    join(data, "services"),
    join(files, "skills"),
    temporary,
  ];
  // The programs people installed for all, as the image links them (Dockerfile).
  const programs = ["usr-local", "linuxbrew"].map((name) => join(base.dataDirectory, name));
  const kept = [eventsDirectory(data), join(data, "transcripts"), receivedFiles(data), library];
  await Promise.all([...own, ...kept].map(ensureDirectory));
  await chmod(temporary, 0o700);
  const readable = [...kept, ...programs.filter((path) => existsSync(path))];
  // The main workspace's folders may be anywhere: the others' programs find them closed there too.
  const closed = [base.dataDirectory, homedir(), ...workFolders(base, true)];
  return await isolatingCommand({ closed, own, files, readable });
}

/** Where agents work and keep their homes: of the main workspace the environment may name others. */
function workFolders(config: AppConfig, isMain: boolean): readonly string[] {
  const { dataDirectory, workspace } = config;
  const homes = agentProfiles.map((profile) => agentHome(profile, dataDirectory, isMain));
  return [join(dataDirectory, "workspace"), workspace, ...homes];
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
