/**
 * Defaults for new chats: the agent they start with, then that agent's
 * starting values for the options it reports (model, effort, mode…). The other
 * agents' values, which a chat moved there with /model starts with, fold away
 * below. Every field is drawn from its own choices, so a new agent or model
 * needs no change here: an on/off option is a switch, any other a picker. A
 * change saves at once, one at a time, since each answer is the whole
 * settings view and an earlier answer arriving late would undo a later one.
 */
import { Check, ChevronDown } from "lucide-react";
import { type ReactElement, useState } from "react";
import type { SettingField } from "../agents/settings.js";
import { commandText } from "../core/command-text.js";
import { requestFieldUpdate } from "./api.js";
import { cn } from "./cn.js";
import type { SettingsView } from "./controller.js";
import { useAppData, useOpenedBot } from "./data.js";
import { ChoiceRow } from "./picker.js";
import { messageOf } from "./shared.js";
import { notifyHaptic } from "./telegram.js";
import { Avatar, Group, Hint, Notice, SectionLabel, ToggleRow } from "./ui.js";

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
  const channel = useOpenedBot()?.channel ?? data.provider;
  const modelCommand = commandText({ channel, isPrivate: true }, "model");
  const [saving, setSaving] = useState<Saving>();
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [othersOpen, setOthersOpen] = useState(false);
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
  const selectedOf = (field: SettingField): string | undefined =>
    saving?.key === field.key ? saving.choice : field.selected;
  const control = (field: SettingField): ReactElement => (
    <SettingControl
      key={field.key}
      field={field}
      selected={selectedOf(field)}
      busy={saving?.key === field.key}
      disabled={saving !== undefined}
      error={errors[field.key]}
      onChange={(choice) => void save(field, choice)}
    />
  );

  // The agent being picked shows its own values at once, before the server answers.
  const startingId = agentField === undefined ? undefined : selectedOf(agentField);
  const agents = agentFields(settings);
  const starting = agents.find((agent) => agent.id === startingId);
  const others = agents.filter((agent) => agent !== starting);
  const options = (agent: AgentFields): ReactElement => (
    <Group key={agent.id}>{agent.fields.map(control)}</Group>
  );

  return (
    <>
      {settings.problems.map((problem) => (
        <Notice key={problem} tone="warning">
          {problem}
        </Notice>
      ))}
      {agentField === undefined ? undefined : (
        <section className="section">
          <SectionLabel>{agentField.label}</SectionLabel>
          <AgentPicker
            field={agentField}
            settings={settings}
            selected={startingId}
            disabled={saving !== undefined}
            onChange={(choice) => void save(agentField, choice)}
          />
          {errors[agentField.key] === undefined ? undefined : (
            <Hint className="text-danger">{errors[agentField.key]}</Hint>
          )}
          <Hint>
            {starting === undefined
              ? "New chats start with this provider."
              : `New chats start with ${starting.name} and the options below.`}{" "}
            Send {modelCommand} in a chat to change that chat’s own.
          </Hint>
        </section>
      )}
      {starting === undefined ? undefined : (
        <section className="section">
          <SectionLabel>{`${starting.name} options`}</SectionLabel>
          {options(starting)}
        </section>
      )}
      {others.length === 0 ? undefined : starting === undefined ? (
        others.map((agent) => (
          <section key={agent.id} className="section">
            <SectionLabel>{`${agent.name} options`}</SectionLabel>
            {options(agent)}
          </section>
        ))
      ) : (
        <section className="section">
          <button
            type="button"
            className="disclosure"
            aria-expanded={othersOpen}
            onClick={() => setOthersOpen((open) => !open)}
          >
            <span className="disclosure-copy">
              <span className="disclosure-title">
                {`${others.map((agent) => agent.name).join(", ")} options`}
              </span>
              <span className="disclosure-detail">
                {`For chats you move there with ${modelCommand}`}
              </span>
            </span>
            <ChevronDown className="disclosure-chevron" aria-hidden="true" />
          </button>
          {othersOpen
            ? others.map((agent) => (
                <div key={agent.id} className="section">
                  {others.length > 1 ? <SectionLabel>{agent.name}</SectionLabel> : undefined}
                  {options(agent)}
                </div>
              ))
            : undefined}
        </section>
      )}
    </>
  );
}

interface AgentPickerProps {
  readonly field: SettingField;
  readonly settings: SettingsView;
  readonly selected: string | undefined;
  readonly disabled: boolean;
  readonly onChange: (choice: string) => void;
}

/** The agents as cards, each with its sign-in; the chosen one is ringed. */
function AgentPicker(props: AgentPickerProps): ReactElement {
  return (
    <div className="agentPicker" role="radiogroup" aria-label={props.field.label}>
      {props.field.choices.map((choice) => {
        const selected = choice.value === props.selected;
        const agent = props.settings.agents.find((entry) => entry.id === choice.value);
        return (
          // biome-ignore lint/a11y/useSemanticElements: a card with an avatar and a status, not a bare radio.
          <button
            key={choice.value}
            type="button"
            role="radio"
            aria-checked={selected}
            className={cn("agentCard", selected && "agentCard-selected")}
            disabled={props.disabled}
            onClick={() => props.onChange(choice.value)}
          >
            <Avatar id={choice.value} name={choice.label} size="l" />
            <span className="agentCard-copy">
              <span className="agentCard-name">{choice.label}</span>
              {agent === undefined ? undefined : (
                <span className={cn("agentCard-status", !agent.signedIn && "text-warning")}>
                  {agent.signedIn ? "Signed in" : "Not signed in"}
                </span>
              )}
            </span>
            <span className="agentCard-check" aria-hidden="true">
              {selected ? <Check /> : undefined}
            </span>
          </button>
        );
      })}
    </div>
  );
}

interface SettingControlProps {
  readonly field: SettingField;
  readonly selected: string | undefined;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly error: string | undefined;
  readonly onChange: (choice: string) => void;
}

/** An on/off option as a switch, any other as a row that opens its choices. */
function SettingControl(props: SettingControlProps): ReactElement {
  const { field } = props;
  if (field.type === "boolean") {
    return (
      <ToggleRow
        id={`setting-${field.key}`}
        label={field.label}
        detail={props.error ?? field.description}
        error={props.error !== undefined}
        checked={props.selected === "true"}
        busy={props.busy}
        disabled={props.disabled}
        onChange={(checked) => props.onChange(String(checked))}
      />
    );
  }
  return (
    <ChoiceRow
      label={field.label}
      description={field.description}
      options={field.choices}
      value={props.selected}
      busy={props.busy}
      disabled={props.disabled}
      error={props.error}
      onChange={props.onChange}
    />
  );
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
