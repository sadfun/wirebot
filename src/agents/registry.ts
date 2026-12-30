/**
 * The agents this Wirebot runs, ready to start on first use. In the container
 * each has a read-only twin: the same provider with the same home, in a process
 * that can change no other file (docker/read-only). A session is of one of the
 * two for good, so a chat goes read-only as it goes to another provider: to a
 * session there, told what was said meanwhile.
 */
import type {
  RequestPermissionRequest,
  SessionConfigOption,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { AcpAgent } from "../acp/agent.js";
import { findOption } from "../acp/options.js";
import type { AgentCommand } from "../acp/process.js";
import { KeyedSerialQueue } from "../shared/async.js";
import { BridgeError } from "../shared/errors.js";
import { ensureDirectory, readFileIfExists } from "../shared/fs.js";
import type { Logger } from "../shared/logger.js";
import type { VoiceTranscriber } from "../transcription/service.js";
import { adapterCommand } from "./adapter.js";
import { type AgentProfile, agentProfiles, fullAccess } from "./profiles.js";
import { type SharedResources, shareWithAgent } from "./shared.js";

export interface AgentsConfig {
  readonly workspace: string;
  /** Where an agent keeps its home. Absolute: its adapter runs in the workspace. */
  readonly home: (profile: AgentProfile) => string;
  /** Their processes stay once they have started, though no session is open. */
  readonly stay: boolean;
  /** Ids of the agents to run, in order; all of them when undefined. */
  readonly enabled: readonly string[] | undefined;
  readonly container: boolean;
  readonly shared: SharedResources;
  /** What every agent's process gets besides its own: the messengers' APIs and their events. */
  readonly environment: Readonly<Record<string, string>>;
  /** What every agent's process is started with, when the workspace is isolated: empty otherwise. */
  readonly isolating: readonly string[];
}

/** The end of a read-only twin's id; the rest is its provider's. */
const readOnlyMark = ":read-only";
/** How long a process stays without a session, if not for good: a read-only twin is one more. */
const spareIdleMs = 5 * 60_000;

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

  private constructor(entries: readonly Entry[], config: AgentsConfig, logger: Logger) {
    this.#entries = new Map(entries.map((entry) => [entry.agent.id, entry]));
    this.#shared = config.shared;
    this.#container = config.container;
    this.#logger = logger;
  }

  public static async create(config: AgentsConfig, logger: Logger): Promise<Agents> {
    const profiles = selectProfiles(config.enabled);
    const { container, isolating, shared, stay } = config;
    const agents = await Promise.all(
      profiles.map(async (profile) => {
        const home = config.home(profile);
        await ensureDirectory(home);
        await profile.prepare?.(home, container, shared.isolated);
        const command = startedWith(
          isolating,
          adapterCommand(profile, home, config.workspace, container, config.environment),
        );
        const agent = new AcpAgent(
          profile.id,
          profile.name,
          command,
          logger.child({ agent: profile.id }),
          {
            quotaThroughSession: profile.quotaThroughSession === true,
            ...(stay ? {} : { endsUnusedMs: spareIdleMs }),
          },
        );
        const own: Entry = { agent, profile, home };
        if (!container) return [own];
        const id = `${profile.id}${readOnlyMark}`;
        const locked = startedWith(["read-only", home], command);
        const twin = new AcpAgent(id, profile.name, locked, logger.child({ agent: id }), {
          endsUnusedMs: spareIdleMs,
        });
        return [own, { agent: twin, profile, home }];
      }),
    );
    const created = new Agents(agents.flat(), config, logger);
    await Promise.all(created.list().map(async ({ id }) => await created.share(id)));
    return created;
  }

  /** The skills and instructions every agent shares. */
  public get shared(): SharedResources {
    return this.#shared;
  }

  /** Link the shared skills into an agent's home again, so a new session sees ones added since. */
  public async share(id: string): Promise<void> {
    const { profile, home } = this.entry(id);
    // One at a time for a home: sessions that open together would link the same skills.
    await this.#sharing.run(
      home,
      async () => await shareWithAgent(this.#shared, profile, home, this.#logger),
    );
  }

  /** The user's instructions for every agent, as they are now; empty when there are none. */
  public async sharedInstructions(): Promise<string> {
    try {
      const { instructions, isolated } = this.#shared;
      return ((await readFileIfExists(instructions, isolated)) ?? "").trim();
    } catch (error) {
      this.#logger.warn("Could not read the shared instructions", { error });
      return "";
    }
  }

  /** The providers' own agents, without the read-only twins. */
  public list(): readonly AcpAgent[] {
    return this.all().filter(({ id }) => !this.isReadOnly(id));
  }

  /** Whether sessions can be read-only here. */
  public get offersReadOnly(): boolean {
    return this.#container;
  }

  /** Whether an agent is a read-only twin. */
  public isReadOnly(id: string): boolean {
    return id.endsWith(readOnlyMark);
  }

  /** The id of an agent's provider: its own, unless it is a read-only twin. */
  public providerOf(id: string): string {
    return this.isReadOnly(id) ? id.slice(0, -readOnlyMark.length) : id;
  }

  /** The provider's agent whose sessions are read-only, or the one whose are not. */
  public variant(id: string, readOnly: boolean): string {
    const provider = this.providerOf(id);
    if (!readOnly) return provider;
    if (this.#container) return `${provider}${readOnlyMark}`;
    throw new BridgeError(
      "Read-only works in Wirebot's Docker image alone. Here, choose one of the provider's own modes.",
      "NO_READ_ONLY",
    );
  }

  /** An account was signed in or out: a twin that runs has the one it read as it started. */
  public async accountChanged(id: string): Promise<void> {
    await this.find(`${id}${readOnlyMark}`)?.restart();
  }

  public async restart(): Promise<void> {
    await Promise.all(this.all().map(async (agent) => await agent.restart()));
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

  /**
   * The agent's modes that work here, by how much they let a session do (see
   * `AgentProfile.modes`): a read-only one changes nothing in any of them.
   */
  public modes(id: string): Readonly<Record<string, number>> {
    const modes = this.profile(id).modes(this.#container);
    if (!this.isReadOnly(id)) return modes;
    return Object.fromEntries(Object.keys(modes).map((mode) => [mode, 0]));
  }

  /** Whether a mode the agent offers is known not to work here. */
  public isBroken(id: string, mode: string): boolean {
    const { modes } = this.profile(id);
    return mode in modes(false) && !(mode in modes(this.#container));
  }

  /** What to answer, without asking anybody, a request that comes of the agent's own check in full access. */
  public ownCheckAnswer(
    id: string,
    options: readonly SessionConfigOption[],
    request: RequestPermissionRequest,
  ): string | undefined {
    const { ownCheck, modes } = this.profile(id);
    const mode = findOption(options, "mode")?.currentValue;
    if (ownCheck === undefined || typeof mode !== "string") return undefined;
    const reason = request.description ?? "";
    if (modes(this.#container)[mode] !== fullAccess) return undefined;
    if (!ownCheck.reason.test(reason)) return undefined;
    return `${ownCheck.answer} ${reason}`;
  }

  /** Voice messages, through the first agent that can transcribe them. */
  public transcriber(): VoiceTranscriber | undefined {
    for (const { agent, profile, home } of this.#entries.values()) {
      const transcriber = profile.transcriber?.(agent, home, this.#shared.isolated);
      if (transcriber !== undefined) return transcriber;
    }
    return undefined;
  }

  public async stop(): Promise<void> {
    await Promise.all(this.all().map(async (agent) => await agent.stop()));
  }

  private all(): readonly AcpAgent[] {
    return [...this.#entries.values()].map((entry) => entry.agent);
  }

  private entry(id: string): Entry {
    const entry = this.#entries.get(id);
    if (entry === undefined) {
      throw new BridgeError(`Wirebot does not run a provider named ${id}.`, "UNKNOWN_AGENT");
    }
    return entry;
  }
}

/** The same command, started by another with its arguments. */
function startedWith(prefix: readonly string[], command: AgentCommand): AgentCommand {
  const [program = command.command, ...args] = [...prefix, command.command, ...command.args];
  return { ...command, command: program, args };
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
