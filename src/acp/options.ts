/** Reading an agent's session options (model, effort, mode…) as ACP describes them. */
import type {
  SessionConfigBoolean,
  SessionConfigOption,
  SessionConfigSelect,
  SessionConfigSelectOption,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";

export type OptionValue = string | boolean;

/** The option kinds Wirebot can show and set; others are the agent's own. */
export type KnownOption =
  | (SessionConfigOption & SessionConfigSelect & { readonly type: "select" })
  | (SessionConfigOption & SessionConfigBoolean & { readonly type: "boolean" });

export function isKnown(option: SessionConfigOption): option is KnownOption {
  return option.type === "select" || option.type === "boolean";
}

/** An option by its id, or else by its category ("model", "mode", "thought_level"). */
export function findOption(
  options: readonly SessionConfigOption[],
  name: string,
): KnownOption | undefined {
  const known = options.filter(isKnown);
  return (
    known.find((option) => option.configId === name) ??
    known.find((option) => option.category === name)
  );
}

/** A select option's values, flattening groups. */
export function selectValues(option: KnownOption): readonly SessionConfigSelectOption[] {
  if (option.type !== "select") return [];
  return option.options.flatMap((entry) => ("groupId" in entry ? entry.options : [entry]));
}

export function offers(option: KnownOption, value: OptionValue): boolean {
  if (option.type === "boolean") return typeof value === "boolean";
  return typeof value === "string" && selectValues(option).some((entry) => entry.value === value);
}

/** The user's choice of a value, where the agent offers it; a new session starts with it. */
export function chosenValue(
  option: KnownOption,
  chosen: OptionValue | undefined,
): OptionValue | undefined {
  return chosen !== undefined && offers(option, chosen) ? chosen : undefined;
}

/** A value as ACP sets it: a select option takes an id, a toggle a boolean. */
export function configValue(
  value: OptionValue,
):
  | { readonly type: "id"; readonly value: string }
  | { readonly type: "boolean"; readonly value: boolean } {
  return typeof value === "boolean" ? { type: "boolean", value } : { type: "id", value };
}

/** How a value reads to a person: a select value's name, or on/off. */
export function valueName(option: KnownOption, value: OptionValue): string {
  if (typeof value === "boolean") return value ? "on" : "off";
  return selectValues(option).find((entry) => entry.value === value)?.name ?? value;
}
