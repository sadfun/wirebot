/**
 * The settings screens Slack and Discord draw in a chat: an overview with a
 * line per setting, and a picker per setting. The settings are the agents'
 * own options (`AgentSettings`); this only shapes them for a chat.
 */
import type { SettingField, SettingsSnapshot } from "../agents/settings.js";
import { errorMessage } from "../shared/errors.js";

/** The settings a chat screen reads and changes, easy to fake in tests. */
export interface SettingsAccess {
  read(): Promise<SettingsSnapshot>;
  set(key: string, value: string | undefined): Promise<void>;
}

const defaultValue = "__default__";

export interface ConfigOverviewModel {
  readonly title: string;
  readonly status?: string;
  readonly fields: readonly SettingField[];
  readonly warnings: readonly string[];
  readonly footer: string;
}

export function overviewModel(snapshot: SettingsSnapshot, status?: string): ConfigOverviewModel {
  return {
    title: "Wirebot settings",
    ...(status === undefined ? {} : { status }),
    fields: snapshot.fields.map((field) => ({ ...field, label: fieldLabel(field) })),
    warnings: snapshot.problems.map((problem) => `⚠️ ${problem}`).slice(0, 3),
    footer:
      "Everyone using this Wirebot shares these settings. A chat's /model changes only that chat.",
  };
}

export interface ConfigPickerOption {
  /** The chosen option carries a "✓ " prefix. */
  readonly label: string;
  /** What `applyConfigValue` takes back. */
  readonly encodedValue: string;
}

export interface ConfigPickerModel {
  readonly field: string;
  readonly label: string;
  readonly currentValue: string;
  readonly note?: string;
  readonly options: readonly ConfigPickerOption[];
}

export function findField(
  snapshot: SettingsSnapshot,
  key: string | undefined,
): SettingField | undefined {
  return snapshot.fields.find((field) => field.key === key);
}

export function pickerModel(field: SettingField): ConfigPickerModel {
  const options = field.choices.map((choice) => ({
    label: `${choice.value === field.chosen ? "✓ " : ""}${choice.label}`,
    encodedValue: encodeURIComponent(choice.value),
  }));
  return {
    field: field.key,
    label: fieldLabel(field),
    currentValue: field.value,
    ...(field.description === undefined ? {} : { note: field.description }),
    options: field.resettable
      ? [
          ...options,
          {
            label: `${field.chosen === undefined ? "✓ " : ""}agent's default`,
            encodedValue: defaultValue,
          },
        ]
      : options,
  };
}

/** A field's name on its own line in a chat, where no heading says whose it is. */
function fieldLabel(field: SettingField): string {
  return field.agent === undefined ? field.label : `${field.agent.name}: ${field.label}`;
}

/** Apply a picker's choice and say how it went. */
export async function applyConfigValue(
  settings: SettingsAccess,
  field: string,
  encoded: string,
): Promise<string> {
  try {
    await settings.set(field, encoded === defaultValue ? undefined : decodeURIComponent(encoded));
    return "✅ Saved. New chats start with it.";
  } catch (error) {
    return `⚠️ ${errorMessage(error)}`;
  }
}
