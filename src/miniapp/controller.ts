/**
 * What the Mini App shows and changes: the agents and their sign-in, the
 * settings every chat starts with, the shared skills, and usage. Everything
 * here is read from the agents and Wirebot's own settings; the Mini App
 * decides nothing about an agent itself.
 */
import type {
  AuthStatusResponse,
  QuotaPool,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { z } from "zod";
import type { Agents } from "../agents/registry.js";
import type { AgentSettings, SettingField } from "../agents/settings.js";
import { type SharedSkill, sharedSkills } from "../agents/shared.js";
import { readSkillResource, type SkillResource } from "../agents/skill-browser.js";
import type { Conversations } from "../conversation/service.js";
import type { Sessions } from "../conversation/sessions.js";
import type { McpServerSetting, WirebotSettingsStore } from "../core/settings-store.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import { wirebotVersion } from "../shared/version.js";

export interface AgentView {
  readonly id: string;
  readonly name: string;
  readonly signedIn: boolean;
  /** What the page says under its name: the account it is signed in with, or why it cannot say. */
  readonly note?: string;
}

export interface SettingsView {
  readonly wirebotVersion: string;
  readonly agents: readonly AgentView[];
  readonly fields: readonly SettingField[];
  readonly problems: readonly string[];
  readonly remoteClientContext: boolean;
  readonly mcpServers: readonly McpServerSetting[];
}

export interface AgentUsage {
  readonly id: string;
  readonly name: string;
  readonly pools: readonly QuotaPool[];
  readonly error?: string;
}

const fieldUpdateSchema = z.strictObject({
  key: z.string().min(1).max(200),
  value: z.string().min(1).max(200).nullable(),
});

/** The parts of Wirebot's settings the Mini App edits directly. */
const wirebotUpdateSchema = z.strictObject({
  remoteClientContext: z.boolean().optional(),
  mcpServers: z.array(z.unknown()).optional(),
});

export class MiniAppController {
  readonly #agents: Agents;
  readonly #settings: AgentSettings;
  readonly #store: WirebotSettingsStore;
  readonly #conversations: Conversations;
  readonly #sessions: Sessions;

  public constructor(options: {
    readonly agents: Agents;
    readonly settings: AgentSettings;
    readonly store: WirebotSettingsStore;
    readonly conversations: Conversations;
    readonly sessions: Sessions;
  }) {
    this.#agents = options.agents;
    this.#settings = options.settings;
    this.#store = options.store;
    this.#conversations = options.conversations;
    this.#sessions = options.sessions;
  }

  /** Whether an update has to wait for what the agents do. */
  public get busy(): boolean {
    return this.#conversations.wouldInterrupt;
  }

  public get mcpServers(): readonly McpServerSetting[] {
    return this.#store.read().mcpServers;
  }

  public async view(): Promise<SettingsView> {
    const [agents, snapshot] = await Promise.all([this.agentViews(), this.#settings.read()]);
    return {
      wirebotVersion,
      agents,
      fields: snapshot.fields,
      problems: snapshot.problems,
      remoteClientContext: this.#store.read().remoteClientContext,
      mcpServers: this.mcpServers,
    };
  }

  public async setField(input: unknown): Promise<SettingsView> {
    const { key, value } = fieldUpdateSchema.parse(input);
    await this.#settings.set(key, value ?? undefined);
    return await this.view();
  }

  public async updateWirebot(input: unknown): Promise<void> {
    const update = wirebotUpdateSchema.parse(input);
    await this.#store.update((current) => ({ ...current, ...update }));
    // Open chats take up MCP servers that changed, those at work once they are done.
    this.#sessions.refresh();
  }

  public async usage(): Promise<readonly AgentUsage[]> {
    return await Promise.all(
      this.#agents.list().map(async (agent): Promise<AgentUsage> => {
        try {
          return { id: agent.id, name: agent.name, pools: await agent.quota() };
        } catch (error) {
          return { id: agent.id, name: agent.name, pools: [], error: errorMessage(error) };
        }
      }),
    );
  }

  public async skills(): Promise<readonly SharedSkill[]> {
    return await sharedSkills(this.#agents.shared);
  }

  public async skillResource(name: string, path: string): Promise<SkillResource> {
    const skill = (await this.skills()).find((candidate) => candidate.name === name);
    if (skill === undefined) throw new BridgeError("That skill was not found.", "SKILL_NOT_FOUND");
    return await readSkillResource(skill.folder, path);
  }

  public async restartAgents(): Promise<void> {
    await this.#conversations.restartAgents();
  }

  private async agentViews(): Promise<readonly AgentView[]> {
    return await Promise.all(
      this.#agents.list().map(async (agent): Promise<AgentView> => {
        try {
          const status = await agent.authStatus();
          const signedIn = status.state === "authenticated" || status.state === "not_required";
          const note = accountNote(status);
          return {
            id: agent.id,
            name: agent.name,
            signedIn,
            ...(note === undefined ? {} : { note }),
          };
        } catch (error) {
          return {
            id: agent.id,
            name: agent.name,
            signedIn: false,
            note: `Unavailable: ${errorMessage(error)}`,
          };
        }
      }),
    );
  }
}

/** The note under an agent's name; its badge already says whether it is signed in. */
function accountNote(status: AuthStatusResponse): string | undefined {
  switch (status.state) {
    case "authenticated":
      return status.accounts?.find((account) => account.active !== false)?.label;
    case "unauthenticated":
      return undefined;
    case "not_required":
      return "No sign-in needed";
    default:
      return "Not sure whether it is signed in";
  }
}
