/**
 * Defaults for new chats: the agent they start with, then each agent's
 * starting values for the options it reports (model, effort, mode…). Every
 * field is drawn from its own choices, so a new agent or model needs no change
 * here. A change saves at once, one at a time, since each answer is the whole
 * settings view and an earlier answer arriving late would undo a later one.
 */
import { Fragment, type ReactElement, useState } from "react";
import type { SettingChoice, SettingField } from "../agents/settings.js";
import { requestFieldUpdate } from "./api.js";
import { cn } from "./cn.js";
import type { SettingsView } from "./controller.js";
import { useAppData } from "./data.js";
import { messageOf } from "./shared.js";
import { notifyHaptic } from "./telegram.js";
import { Field, FormHeading, Hint, Notice, Rule, Segmented } from "./ui.js";

/** The choice that clears a field, so the agent's own default applies. */
const agentDefault = "";

interface AgentFields {
  readonly id: string;
  readonly name: string;
  readonly fields: readonly SettingField[];
}

interface Saving {
  readonly key: string;
  readonly choice: string;
}

export function NewChatDefaults({ settings }: { readonly settings: SettingsView }): ReactElement {
  const data = useAppData();
  const [saving, setSaving] = useState<Saving>();
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  // Wirebot's own field picks the agent; every other belongs to an agent.
  const agentField = settings.fields.find((field) => field.agent === undefined);

  const save = async (field: SettingField, choice: string): Promise<void> => {
    if (saving !== undefined || choice === selectedChoice(field)) return;
    setSaving({ key: field.key, choice });
    setErrors(({ [field.key]: _previous, ...others }) => others);
    try {
      data.setSettings(
        await requestFieldUpdate(field.key, choice === agentDefault ? null : choice),
      );
      notifyHaptic("success");
    } catch (error) {
      setErrors((current) => ({ ...current, [field.key]: messageOf(error) }));
      notifyHaptic("error");
    } finally {
      setSaving(undefined);
    }
  };
  const control = (field: SettingField): ReactElement => (
    <SettingControl
      key={field.key}
      field={field}
      selected={saving?.key === field.key ? saving.choice : selectedChoice(field)}
      disabled={saving !== undefined}
      error={errors[field.key]}
      onChange={(choice) => void save(field, choice)}
    />
  );

  return (
    <>
      {settings.problems.map((problem) => (
        <Notice key={problem} tone="warning">
          {problem}
        </Notice>
      ))}
      {agentField === undefined ? undefined : control(agentField)}
      <Hint>
        New chats start with this agent, and each agent starts its sessions with the values below.
        Send /model in a chat to change that chat’s own.
      </Hint>
      {agentFields(settings).map((agent) => (
        <Fragment key={agent.id}>
          <Rule />
          <FormHeading>{agent.name}</FormHeading>
          {agent.fields.map(control)}
        </Fragment>
      ))}
    </>
  );
}

interface SettingControlProps {
  readonly field: SettingField;
  readonly selected: string;
  readonly disabled: boolean;
  readonly error: string | undefined;
  readonly onChange: (choice: string) => void;
}

/** A field's choices as a segmented control when they fit on a phone, else a select. */
function SettingControl(props: SettingControlProps): ReactElement {
  const { field } = props;
  const id = `setting-${field.key}`;
  const choices = field.choices;
  const segmented = fitsSegmented(field);
  const hint = fieldHint(field);
  if (segmented) {
    const options: readonly SettingChoice[] = field.resettable
      ? [{ value: agentDefault, label: "Default" }, ...choices]
      : choices;
    return (
      <Field label={field.label} as="span" hint={hint} issue={props.error}>
        <Segmented
          aria-label={field.label}
          options={options}
          value={props.selected}
          disabled={props.disabled}
          onChange={props.onChange}
        />
      </Field>
    );
  }
  return (
    <Field label={field.label} htmlFor={id} hint={hint} issue={props.error}>
      <select
        id={id}
        className={cn("control control-select", props.error !== undefined && "control-error")}
        value={props.selected}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.currentTarget.value)}
      >
        {field.resettable ? (
          <option value={agentDefault}>Agent’s default</option>
        ) : field.chosen === undefined ? (
          <option value={agentDefault} disabled>
            Choose…
          </option>
        ) : undefined}
        {choices.map((choice) => (
          <option key={choice.value} value={choice.value}>
            {choice.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

function selectedChoice(field: SettingField): string {
  return field.chosen ?? agentDefault;
}

/** Up to four short choices fit side by side on a phone; more get a select. */
function fitsSegmented(field: SettingField): boolean {
  const count = field.choices.length + (field.resettable ? 1 : 0);
  return count <= 4 && field.choices.every((choice) => choice.label.length <= 10);
}

/** The field's description, and what applies when the agent's default does. */
function fieldHint(field: SettingField): string | undefined {
  const now = field.resettable && field.chosen === undefined ? `Now ${field.value}.` : undefined;
  const parts = [field.description, now].filter((part) => part !== undefined && part.length > 0);
  return parts.length === 0 ? undefined : parts.join(" ");
}

/** Each agent's fields, in the order the server lists them. */
function agentFields(settings: SettingsView): readonly AgentFields[] {
  const byAgent = new Map<string, AgentFields>();
  for (const field of settings.fields) {
    if (field.agent === undefined) continue;
    const entry = byAgent.get(field.agent.id) ?? { ...field.agent, fields: [] };
    byAgent.set(field.agent.id, { ...entry, fields: [...entry.fields, field] });
  }
  return [...byAgent.values()];
}
