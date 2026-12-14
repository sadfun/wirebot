/**
 * The settings people change from a chat or the Mini App: the agent new chats
 * start with, and each agent's starting values for the options it offers
 * (model, effort, mode…). The choices are what the agents report, so a new
 * agent or model shows up here without a change to Wirebot.
 */
import {
  isKnown,
  type KnownOption,
  type OptionValue,
  offers,
  selectValues,
  valueName,
} from "../acp/options.js";
import type { WirebotSettingsStore } from "../core/settings-store.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Agents } from "./registry.js";

export interface SettingChoice {
  readonly value: string;
  readonly label: string;
}

export interface SettingField {
  /** `agent`, or `<agent id>.<option id>`. */
  readonly key: string;
  /** The agent whose option this is; absent for Wirebot's own. */
  readonly agent?: { readonly id: string; readonly name: string };
  readonly label: string;
  readonly description?: string;
  /** What applies now, as a person reads it. */
  readonly value: string;
  /** The value chosen here; absent when the agent's own default applies. */
  readonly chosen?: string;
  readonly choices: readonly SettingChoice[];
  /** Whether the field can go back to the agent's default. */
  readonly resettable: boolean;
}

export interface SettingsSnapshot {
  readonly fields: readonly SettingField[];
  /** Agents whose options could not be read, with why. */
  readonly problems: readonly string[];
}

export const agentField = "agent";

export class AgentSettings {
  readonly #agents: Agents;
  readonly #store: WirebotSettingsStore;

  public constructor(agents: Agents, store: WirebotSettingsStore) {
    this.#agents = agents;
    this.#store = store;
  }

  public async read(): Promise<SettingsSnapshot> {
    const problems: string[] = [];
    const perAgent = await Promise.all(
      this.#agents.list().map(async (agent) => {
        try {
          return (await agent.sessionOptions())
            .filter(isKnown)
            .map((option) => this.optionField(agent.id, agent.name, option));
        } catch (error) {
          problems.push(`${agent.name}: ${errorMessage(error)}`);
          return [];
        }
      }),
    );
    return { fields: [this.agentField(), ...perAgent.flat()], problems };
  }

  /** Set a field; `undefined` goes back to the agent's default. */
  public async set(key: string, value: string | undefined): Promise<void> {
    const settings = this.#store.read();
    if (key === agentField) {
      if (value !== undefined && this.#agents.find(value) === undefined) {
        throw new BridgeError(`There is no agent ${value}.`, "UNKNOWN_AGENT");
      }
      await this.#store.update({ ...settings, defaultAgent: value ?? null });
      return;
    }
    const [agentId = "", configId = ""] = splitKey(key);
    const options = await this.#agents.get(agentId).sessionOptions();
    const option = options.filter(isKnown).find((candidate) => candidate.configId === configId);
    if (option === undefined) {
      throw new BridgeError(`There is no setting ${key}.`, "UNKNOWN_SETTING");
    }
    const { [configId]: _previous, ...others } = settings.agentOptions[agentId] ?? {};
    const parsed = value === undefined ? undefined : parse(option, value);
    if (parsed !== undefined && !offers(option, parsed)) {
      throw new BridgeError(`${option.name} has no value ${value}.`, "UNKNOWN_VALUE");
    }
    await this.#store.update({
      ...settings,
      agentOptions: {
        ...settings.agentOptions,
        [agentId]: parsed === undefined ? others : { ...others, [configId]: parsed },
      },
    });
  }

  private agentField(): SettingField {
    const agents = this.#agents.list();
    const current = this.#agents.starting(this.#store.read().defaultAgent);
    return {
      key: agentField,
      label: "Agent for new chats",
      value: current?.name ?? "none",
      ...(current === undefined ? {} : { chosen: current.id }),
      choices: agents.map((agent) => ({ value: agent.id, label: agent.name })),
      resettable: false,
    };
  }

  private optionField(agentId: string, agentName: string, option: KnownOption): SettingField {
    const chosen = this.#store.read().agentOptions[agentId]?.[option.configId];
    const applies = chosen !== undefined && offers(option, chosen) ? chosen : undefined;
    return {
      key: `${agentId}.${option.configId}`,
      agent: { id: agentId, name: agentName },
      label: option.name,
      ...(option.description == null ? {} : { description: option.description }),
      value:
        applies === undefined
          ? `${valueName(option, option.currentValue)} (default)`
          : valueName(option, applies),
      ...(applies === undefined ? {} : { chosen: String(applies) }),
      choices:
        option.type === "boolean"
          ? [true, false].map((value) => ({
              value: String(value),
              label: valueName(option, value),
            }))
          : selectValues(option).map((entry) => ({ value: entry.value, label: entry.name })),
      resettable: true,
    };
  }
}

function splitKey(key: string): readonly string[] {
  const dot = key.indexOf(".");
  return dot < 0 ? [key] : [key.slice(0, dot), key.slice(dot + 1)];
}

function parse(option: KnownOption, value: string): OptionValue {
  return option.type === "boolean" ? value === "true" : value;
}
