/**
 * The settings people change from a chat or the Mini App: the agent new chats
 * start with, and each agent's starting values for the options it offers
 * (model, effort, mode…). The choices are what the agents report, so a new
 * agent or model shows up here without a change to Wirebot.
 */
import {
  chosenValue,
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
  /** An on/off option offers the choices `true` and `false`. */
  readonly type: "boolean" | "select";
  /** What applies now, as a person reads it. */
  readonly value: string;
  /** The choice that applies now: the one made here, or else the agent's own default. */
  readonly selected?: string;
  readonly choices: readonly SettingChoice[];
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
          return (await agent.sessionSetup()).configOptions
            .filter(isKnown)
            .map((option) => this.optionField(agent.id, agent.name, option))
            .filter((field) => field.choices.length > 1);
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
    if (key === agentField) {
      if (value !== undefined && this.#agents.find(value) === undefined) {
        throw new BridgeError(`There is no provider ${value}.`, "UNKNOWN_AGENT");
      }
      await this.#store.update((settings) => ({ ...settings, defaultAgent: value ?? null }));
      return;
    }
    const [agentId = "", configId = ""] = splitKey(key);
    const { configOptions: options } = await this.#agents.get(agentId).sessionSetup();
    const option = options.filter(isKnown).find((candidate) => candidate.configId === configId);
    if (option === undefined) {
      throw new BridgeError(`There is no setting ${key}.`, "UNKNOWN_SETTING");
    }
    const parsed = value === undefined ? undefined : parse(option, value);
    if (parsed !== undefined && !offers(option, parsed)) {
      throw new BridgeError(`${option.name} has no value ${value}.`, "UNKNOWN_VALUE");
    }
    // The agent's own default is no choice: picked, it goes on following the agent's default.
    const chosen = parsed === option.currentValue ? undefined : parsed;
    await this.#store.update((settings) => {
      const values = { ...settings.agentOptions[agentId], [configId]: chosen };
      return {
        ...settings,
        agentOptions: { ...settings.agentOptions, [agentId]: inAgentOrder(values, options) },
      };
    });
  }

  private agentField(): SettingField {
    const agents = this.#agents.list();
    const current = this.#agents.starting(this.#store.read().defaultAgent);
    return {
      key: agentField,
      label: "Provider for new chats",
      type: "select",
      value: current?.name ?? "none",
      ...(current === undefined ? {} : { selected: current.id }),
      choices: agents.map((agent) => ({ value: agent.id, label: agent.name })),
    };
  }

  private optionField(agentId: string, agentName: string, option: KnownOption): SettingField {
    const chosen = this.#store.read().agentOptions[agentId]?.[option.configId];
    const applies = chosenValue(option, chosen) ?? option.currentValue;
    // Nobody is offered a mode that does not work here, but one that applies shows.
    const works = (value: string): boolean =>
      option.category !== "mode" || value === applies || !this.#agents.isBroken(agentId, value);
    return {
      key: `${agentId}.${option.configId}`,
      agent: { id: agentId, name: agentName },
      label: option.name,
      ...(option.description == null ? {} : { description: option.description }),
      type: option.type === "boolean" ? "boolean" : "select",
      value: valueName(option, applies),
      selected: String(applies),
      choices:
        option.type === "boolean"
          ? [true, false].map((value) => ({
              value: String(value),
              label: valueName(option, value),
            }))
          : selectValues(option)
              .filter((entry) => works(entry.value))
              .map((entry) => ({ value: entry.value, label: entry.name })),
    };
  }
}

/**
 * The values set, in the order the agent lists its options: it applies them in
 * that order, each against the ones before, so a model comes before the
 * efforts it offers.
 */
function inAgentOrder(
  values: Readonly<Record<string, OptionValue | undefined>>,
  options: readonly { readonly configId: string }[],
): Record<string, OptionValue> {
  const order = new Set([...options.map((option) => option.configId), ...Object.keys(values)]);
  return Object.fromEntries(
    [...order].flatMap((id) => {
      const value = values[id];
      return value === undefined ? [] : [[id, value]];
    }),
  );
}

function splitKey(key: string): readonly string[] {
  const dot = key.indexOf(".");
  return dot < 0 ? [key] : [key.slice(0, dot), key.slice(dot + 1)];
}

/** Anything but `true` or `false` stays a string, which no boolean option offers. */
function parse(option: KnownOption, value: string): OptionValue {
  if (option.type !== "boolean" || (value !== "true" && value !== "false")) return value;
  return value === "true";
}
