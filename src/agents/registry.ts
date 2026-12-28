/** The agents this Wirebot runs, ready to start on first use. */
import { join, resolve } from "node:path";
import type {
  RequestPermissionRequest,
  SessionConfigOption,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { AcpAgent } from "../acp/agent.js";
import { findOption } from "../acp/options.js";
import { KeyedSerialQueue } from "../shared/async.js";
import { BridgeError } from "../shared/errors.js";
import { ensureDirectory, readFileIfExists } from "../shared/fs.js";
import type { Logger } from "../shared/logger.js";
import type { VoiceTranscriber } from "../transcription/service.js";
import { agentCommand, installAgents } from "./install.js";
import { type AgentProfile, agentProfiles, fullAccess } from "./profiles.js";
import { type SharedResources, shareWithAgent } from "./shared.js";

export interface AgentsConfig {
  readonly dataDirectory: string;
  readonly workspace: string;
  readonly toolchainsDirectory: string;
  /** Adapters installed with the image; otherwise Wirebot installs them. */
  readonly agentsDirectory: string | undefined;
  /** Ids of the agents to run, in order; all of them when undefined. */
  readonly enabled: readonly string[] | undefined;
  readonly container: boolean;
  readonly shared: SharedResources;
  /** What every agent's process gets besides its own: the messengers' APIs and their events. */
  readonly environment: Readonly<Record<string, string>>;
}

interface Entry {
  readonly agent: AcpAgent;
  readonly profile: AgentProfile;
  readonly home: string;
}

export class Agents {
  readonly #entries: ReadonlyMap<string, Entry>;
  readonly #shared: SharedResources;
  readonly #container: boolean;
  readonly #logger: Logger;
  readonly #sharing = new KeyedSerialQueue();

  private constructor(
    entries: readonly Entry[],
    shared: SharedResources,
    container: boolean,
    logger: Logger,
  ) {
    this.#entries = new Map(entries.map((entry) => [entry.agent.id, entry]));
    this.#shared = shared;
    this.#container = container;
    this.#logger = logger;
  }

  public static async create(config: AgentsConfig, logger: Logger): Promise<Agents> {
    const profiles = selectProfiles(config.enabled);
    const installed =
      config.agentsDirectory ?? (await installAgents(config.toolchainsDirectory, logger));
    const agents = await Promise.all(
      profiles.map(async (profile) => {
        // Absolute: the adapter runs in the workspace, and a relative home would move with it.
        const home = resolve(
          process.env[profile.home.variable] ?? join(config.dataDirectory, profile.home.directory),
        );
        await ensureDirectory(home);
        await profile.prepare?.(home, config.container);
        const command = await agentCommand(
          installed,
          profile,
          home,
          config.workspace,
          config.container,
          config.environment,
        );
        const agent = new AcpAgent(
          profile.id,
          profile.name,
          command,
          logger.child({ agent: profile.id }),
          { quotaThroughSession: profile.quotaThroughSession === true },
        );
        return { agent, profile, home };
      }),
    );
    const created = new Agents(agents, config.shared, config.container, logger);
    await Promise.all(agents.map(async ({ profile }) => await created.share(profile.id)));
    return created;
  }

  /** The skills and instructions every agent shares. */
  public get shared(): SharedResources {
    return this.#shared;
  }

  /** Link the shared skills into an agent's home again, so a new session sees ones added since. */
  public async share(id: string): Promise<void> {
    const { profile, home } = this.entry(id);
    // One at a time for an agent: sessions that open together would link the same skills.
    await this.#sharing.run(
      id,
      async () => await shareWithAgent(this.#shared, profile, home, this.#logger),
    );
  }

  /** The user's instructions for every agent, as they are now; empty when there are none. */
  public async sharedInstructions(): Promise<string> {
    try {
      return ((await readFileIfExists(this.#shared.instructions)) ?? "").trim();
    } catch (error) {
      this.#logger.warn("Could not read the shared instructions", { error });
      return "";
    }
  }

  public list(): readonly AcpAgent[] {
    return [...this.#entries.values()].map((entry) => entry.agent);
  }

  public find(id: string): AcpAgent | undefined {
    return this.#entries.get(id)?.agent;
  }

  public get(id: string): AcpAgent {
    return this.entry(id).agent;
  }

  /** An agent by its id or its name, as a person types it. */
  public lookup(word: string): AcpAgent | undefined {
    const wanted = word.trim().toLowerCase();
    return this.list().find((agent) => agent.id === wanted || agent.name.toLowerCase() === wanted);
  }

  /** The agent new chats start on: the chosen one, or else the first. */
  public starting(chosen: string | null | undefined): AcpAgent | undefined {
    return (chosen == null ? undefined : this.find(chosen)) ?? this.list()[0];
  }

  public profile(id: string): AgentProfile {
    return this.entry(id).profile;
  }

  /** The agent's modes that work here, by how much they let a session do (see `AgentProfile.modes`). */
  public modes(id: string): Readonly<Record<string, number>> {
    return this.profile(id).modes(this.#container);
  }

  /** What to answer, without asking anybody, a request that comes of the agent's own check in full access. */
  public ownCheckAnswer(
    id: string,
    options: readonly SessionConfigOption[],
    request: RequestPermissionRequest,
  ): string | undefined {
    const { ownCheck } = this.profile(id);
    const mode = findOption(options, "mode")?.currentValue;
    if (ownCheck === undefined || typeof mode !== "string") return undefined;
    const reason = request.description ?? "";
    if (this.modes(id)[mode] !== fullAccess || !ownCheck.reason.test(reason)) return undefined;
    return `${ownCheck.answer} ${reason}`;
  }

  /** Voice messages, through the first agent that can transcribe them. */
  public transcriber(): VoiceTranscriber | undefined {
    for (const { agent, profile, home } of this.#entries.values()) {
      const transcriber = profile.transcriber?.(agent, home);
      if (transcriber !== undefined) return transcriber;
    }
    return undefined;
  }

  public async stop(): Promise<void> {
    await Promise.all(this.list().map(async (agent) => await agent.stop()));
  }

  private entry(id: string): Entry {
    const entry = this.#entries.get(id);
    if (entry === undefined) {
      throw new BridgeError(`Wirebot does not run a provider named ${id}.`, "UNKNOWN_AGENT");
    }
    return entry;
  }
}

function selectProfiles(enabled: readonly string[] | undefined): readonly AgentProfile[] {
  if (enabled === undefined) return agentProfiles;
  return enabled.map((id) => {
    const profile = agentProfiles.find((candidate) => candidate.id === id);
    if (profile === undefined) {
      const known = agentProfiles.map((candidate) => candidate.id).join(", ");
      throw new BridgeError(
        `WIREBOT_AGENTS names an unknown provider: ${id} (known: ${known}).`,
        "UNKNOWN_AGENT",
      );
    }
    return profile;
  });
}
