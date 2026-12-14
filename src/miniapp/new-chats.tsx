/**
 * Defaults for new chats: the agent they start with, then that agent's
 * starting values for the options it reports (model, effort, mode…). The other
 * agents' values, which a chat moved there with /model starts with, fold away
 * below. Every field is drawn from its own choices, so a new agent or model
 * needs no change here. A change saves at once, one at a time, since each
 * answer is the whole settings view and an earlier answer arriving late would
 * undo a later one.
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
    if (saving !== undefined || choice === field.selected) return;
    setSaving({ key: field.key, choice });
    setErrors(({ [field.key]: _previous, ...others }) => others);
    try {
      data.setSettings(await requestFieldUpdate(field.key, choice));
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
      selected={saving?.key === field.key ? saving.choice : field.selected}
      disabled={saving !== undefined}
      error={errors[field.key]}
      onChange={(choice) => void save(field, choice)}
    />
  );

  // The agent being picked shows its own values at once, before the server answers.
  const startingId =
    agentField === undefined
      ? undefined
      : saving?.key === agentField.key
        ? saving.choice
        : agentField.selected;
  const agents = agentFields(settings);
  const starting = agents.find((agent) => agent.id === startingId);
  const others = agents.filter((agent) => agent !== starting);
  const section = (agent: AgentFields): ReactElement => (
    <Fragment key={agent.id}>
      <Rule />
      <FormHeading>{agent.name}</FormHeading>
      {agent.fields.map(control)}
    </Fragment>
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
        {starting === undefined
          ? "New chats start with this agent."
          : `New chats start with ${starting.name} and the values below.`}{" "}
        Send /model in a chat to change that chat’s own.
      </Hint>
      {starting === undefined ? undefined : section(starting)}
      {others.length === 0 ? undefined : starting === undefined ? (
        others.map(section)
      ) : (
        <details>
          <summary className="cursor-pointer text-[13px] leading-[18px] text-muted-foreground">
            {others.map((agent) => agent.name).join(", ")} settings, for chats you move there with
            /model
          </summary>
          <div className="form mt-[22px]">{others.map(section)}</div>
        </details>
      )}
    </>
  );
}

interface SettingControlProps {
  readonly field: SettingField;
  readonly selected: string | undefined;
  readonly disabled: boolean;
  readonly error: string | undefined;
  readonly onChange: (choice: string) => void;
}

/** A field's choices as a segmented control when they fit on a phone, else a select. */
function SettingControl(props: SettingControlProps): ReactElement {
  const { field } = props;
  const id = `setting-${field.key}`;
  const choices = field.choices;
  const hint = field.description;
  if (fitsSegmented(choices)) {
    return (
      <Field label={field.label} as="span" hint={hint} issue={props.error}>
        <Segmented
          aria-label={field.label}
          options={choices}
          value={props.selected ?? ""}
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
        value={props.selected ?? ""}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.currentTarget.value)}
      >
        {props.selected === undefined ? (
          <option value="" disabled>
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

/** Up to four short choices fit side by side on a phone; more get a select. */
function fitsSegmented(choices: readonly SettingChoice[]): boolean {
  return choices.length <= 4 && choices.every((choice) => choice.label.length <= 10);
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
