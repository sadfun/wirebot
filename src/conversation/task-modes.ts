/**
 * The mode a task runs in. A task is let do no more than the session that
 * hands it over: agents name their modes differently, so they are compared by
 * how much each lets a session do on its own (`AgentProfile.modes`).
 */
import type {
  SessionConfigOption,
  SessionConfigSelectOption,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { chosenValue, findOption, type OptionValue, selectValues } from "../acp/options.js";
import { BridgeError } from "../shared/errors.js";

interface Party {
  readonly name: string;
  /** Its modes that work here, by how much they allow. */
  readonly ranks: Readonly<Record<string, number>>;
  readonly options: readonly SessionConfigOption[];
}

export interface ModeRequest {
  /** The session that hands the task over. */
  readonly giver: Party;
  /** The agent it goes to, with a new session's options. */
  readonly agent: Party;
  /** The person's options for that agent's new sessions. */
  readonly starting: Readonly<Record<string, OptionValue>>;
  /** Whether it could take the task read-only, in any of its modes. */
  readonly offersReadOnly: boolean;
}

export interface ModeChoice {
  readonly configId: string;
  readonly value: string;
}

export interface UsableModes {
  /** Those the task may run in. */
  readonly values: readonly SessionConfigSelectOption[];
  /** The one it runs in unless another is asked for: the person's, or the widest it may; none when it may in none. */
  readonly inherited: string | undefined;
  /** The mode asked for, or the inherited one; refused when there is none, or the task may not run in it. */
  pick(wanted: string | undefined): ModeChoice;
  /** Whether a session in the mode may do more than the giver. */
  exceeds(mode: string): boolean;
}

/** Undefined for an agent without modes. */
export function usableModes(request: ModeRequest): UsableModes | undefined {
  const { giver, agent, starting, offersReadOnly } = request;
  const option = findOption(agent.options, "mode");
  if (option?.type !== "select") return undefined;
  const own = findOption(giver.options, "mode")?.currentValue;
  // A mode of the giver's that nothing is known of allows as little as any.
  const ceiling = own === undefined ? Number.POSITIVE_INFINITY : (giver.ranks[String(own)] ?? 0);
  const rank = (value: string): number | undefined => agent.ranks[value];
  // One nothing is known of may allow as much as the widest.
  const highest = Math.max(...Object.values(agent.ranks));
  const persons = String(chosenValue(option, starting[option.configId]) ?? option.currentValue);
  // Of those, the person's own alone is known to work here.
  const values = selectValues(option).filter(({ value }) => {
    return (rank(value) ?? (value === persons ? highest : Number.POSITIVE_INFINITY)) <= ceiling;
  });
  const allowed = values.map(({ value }) => value);
  const widest = values.toSorted(
    (left, right) => (rank(right.value) ?? 0) - (rank(left.value) ?? 0),
  )[0];
  const inherited = allowed.includes(persons) ? persons : widest?.value;
  return {
    values,
    inherited,
    exceeds: (mode) => (rank(mode) ?? highest) > ceiling,
    pick: (wanted = inherited) => {
      if (wanted !== undefined && allowed.includes(wanted)) {
        return { configId: option.configId, value: wanted };
      }
      if (allowed.length === 0) {
        throw new BridgeError(
          `${agent.name} has no mode here that allows no more than yours, ${String(own)}, so ${giver.name} ${offersReadOnly ? "can hand it a task with read_only alone" : "cannot hand it a task"}.`,
          "MODE_TOO_WIDE",
        );
      }
      throw new BridgeError(
        `${agent.name} cannot take a task in the mode ${String(wanted)}: it has no such mode that works here, or it allows more than yours, ${String(own)}. It can take one in: ${allowed.join(", ")}.`,
        "MODE_TOO_WIDE",
      );
    },
  };
}
