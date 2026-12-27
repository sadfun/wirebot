/** The fields of the schedule editor: the task, and when it runs. */
import { CalendarClock } from "lucide-react";
import type { ReactElement } from "react";
import { type WeekdayCode, weekdayCodes } from "../automations/rule.js";
import type { ManagedSchedule } from "../automations/schedules.js";
import { cn } from "./cn.js";
import { ExpandableTextarea } from "./dialogs.js";
import { type Cadence, maximumInterval, type ScheduleDraft, timesText } from "./schedule-draft.js";
import { Chips, Field, SectionLabel, Segmented } from "./ui.js";

const runsOptions = [
  { value: "once", label: "Once" },
  { value: "repeatedly", label: "Repeatedly" },
] as const;

const cadenceOptions = [
  { value: "minutely", label: "Minutes" },
  { value: "hourly", label: "Hourly" },
  { value: "daily", label: "Daily" },
  { value: "weekdays", label: "Weekdays" },
  { value: "weekly", label: "Weekly" },
  { value: "custom", label: "Custom" },
] as const satisfies readonly { readonly value: Cadence; readonly label: string }[];

const intervalUnits: Readonly<Partial<Record<Cadence, string>>> = {
  minutely: "minute",
  hourly: "hour",
  daily: "day",
  weekly: "week",
};

const weekdayLabels: Readonly<Record<WeekdayCode, string>> = {
  MO: "Monday",
  TU: "Tuesday",
  WE: "Wednesday",
  TH: "Thursday",
  FR: "Friday",
  SA: "Saturday",
  SU: "Sunday",
};

interface ScheduleFieldsProps {
  readonly draft: ScheduleDraft;
  /** The schedule being edited; none for a new one. */
  readonly schedule: ManagedSchedule | undefined;
  readonly desktop: boolean;
  readonly disabled: boolean;
  readonly onChange: (changes: Partial<ScheduleDraft>) => void;
}

export function ScheduleFields(props: ScheduleFieldsProps): ReactElement {
  const { draft, schedule, disabled, onChange } = props;
  return (
    <>
      <SectionLabel>Task</SectionLabel>
      <Field label="Name" htmlFor="schedule-name">
        <input
          id="schedule-name"
          className="control"
          value={draft.name}
          maxLength={200}
          autoComplete="off"
          placeholder="Daily project check"
          disabled={disabled}
          onChange={(event) => onChange({ name: event.currentTarget.value })}
        />
      </Field>
      <Field label="Instructions" htmlFor="schedule-prompt" hint={promptHint(schedule)}>
        <ExpandableTextarea
          id="schedule-prompt"
          className="control-prompt"
          label="schedule instructions"
          value={draft.prompt}
          maxLength={20_000}
          rows={props.desktop ? 5 : 4}
          placeholder="Check the repository for failed CI runs and summarize anything actionable."
          disabled={disabled}
          onValueChange={(prompt) => onChange({ prompt })}
        />
      </Field>
      <SectionLabel>When</SectionLabel>
      <Segmented
        aria-label="Runs"
        options={runsOptions}
        value={draft.runs}
        disabled={disabled}
        onChange={(runs) => onChange({ runs })}
      />
      {draft.runs === "once" ? (
        <OnceFields {...{ draft, disabled, onChange }} />
      ) : (
        <RepeatFields {...{ draft, disabled, onChange }} />
      )}
      <div className="callout callout-accent">
        <CalendarClock aria-hidden="true" />
        <span>{timesText(draft, schedule?.start_at)}</span>
      </div>
    </>
  );
}

function promptHint(schedule: ManagedSchedule | undefined): string {
  const session =
    schedule?.kind === "heartbeat"
      ? "Every run continues the session it was made in"
      : "Every run starts a fresh session";
  const chat =
    schedule === undefined
      ? "your chat with the bot"
      : (schedule.chat.title ?? "the chat it was made in");
  return `The full prompt Wirebot receives. ${session}. Its last message is posted in ${chat}; for it to write to another chat, give that chat's ids in the messenger; say so if this chat should hear nothing.`;
}

type TimeFieldsProps = Pick<ScheduleFieldsProps, "draft" | "disabled" | "onChange">;

function OnceFields(props: TimeFieldsProps): ReactElement {
  const { draft, disabled, onChange } = props;
  return (
    <>
      <div className="fieldRow fieldRow-day">
        <Field label="Day" htmlFor="schedule-date">
          <input
            id="schedule-date"
            className="control"
            type="date"
            // Without it the year takes six digits before the caret moves on.
            max="9999-12-31"
            value={draft.date}
            disabled={disabled}
            onChange={(event) => onChange({ date: event.currentTarget.value })}
          />
        </Field>
        <TimeField {...props} />
      </div>
      <TimeZoneField {...props} />
    </>
  );
}

function RepeatFields(props: TimeFieldsProps): ReactElement {
  const { draft, disabled, onChange } = props;
  const { cadence } = draft;
  const unit = intervalUnits[cadence];
  return (
    <>
      <Field label="Repeats" as="span">
        <Chips
          aria-label="Repeats"
          options={cadenceOptions}
          value={cadence}
          disabled={disabled}
          onChange={(chosen) => onChange({ cadence: chosen })}
        />
      </Field>
      {unit === undefined ? undefined : (
        <Field label="Every" htmlFor="schedule-interval">
          <div className="intervalControl">
            <input
              id="schedule-interval"
              className="control"
              type="number"
              inputMode="numeric"
              min={1}
              max={maximumInterval}
              value={draft.interval}
              disabled={disabled}
              onChange={(event) => onChange({ interval: event.currentTarget.value })}
            />
            <span className="intervalControl-unit">
              {Number(draft.interval) === 1 ? unit : `${unit}s`}
            </span>
          </div>
        </Field>
      )}
      {cadence === "minutely" || cadence === "custom" ? (
        <TimeZoneField {...props} />
      ) : (
        <div className="fieldRow">
          {cadence === "hourly" ? <MinuteField {...props} /> : <TimeField {...props} />}
          <TimeZoneField {...props} />
        </div>
      )}
      {cadence === "weekly" ? <WeekdaysField {...props} /> : undefined}
      {cadence === "custom" ? (
        <Field
          label="RRULE"
          htmlFor="schedule-rrule"
          hint="One bounded RRULE line; DTSTART is managed by Wirebot."
        >
          <ExpandableTextarea
            id="schedule-rrule"
            className="control-mono"
            label="custom RRULE"
            value={draft.customRule}
            rows={3}
            maxLength={4_096}
            spellCheck={false}
            disabled={disabled}
            onValueChange={(customRule) => onChange({ customRule })}
          />
        </Field>
      ) : undefined}
    </>
  );
}

function TimeField({ draft, disabled, onChange }: TimeFieldsProps): ReactElement {
  return (
    <Field label="Time" htmlFor="schedule-time">
      <input
        id="schedule-time"
        className="control"
        type="time"
        value={draft.time}
        disabled={disabled}
        onChange={(event) => onChange({ time: event.currentTarget.value })}
      />
    </Field>
  );
}

function MinuteField({ draft, disabled, onChange }: TimeFieldsProps): ReactElement {
  return (
    <Field label="At minute" htmlFor="schedule-minute">
      <input
        id="schedule-minute"
        className="control"
        type="number"
        inputMode="numeric"
        min={0}
        max={59}
        value={draft.minute}
        disabled={disabled}
        onChange={(event) => onChange({ minute: event.currentTarget.value })}
      />
    </Field>
  );
}

function TimeZoneField({ draft, disabled, onChange }: TimeFieldsProps): ReactElement {
  return (
    <Field label="Time zone" htmlFor="schedule-time-zone">
      <input
        id="schedule-time-zone"
        className="control"
        value={draft.timeZone}
        maxLength={128}
        autoComplete="off"
        spellCheck={false}
        placeholder="Europe/Warsaw"
        disabled={disabled}
        onChange={(event) => onChange({ timeZone: event.currentTarget.value })}
      />
    </Field>
  );
}

function WeekdaysField({ draft, disabled, onChange }: TimeFieldsProps): ReactElement {
  const { days } = draft;
  // In the week's order, so that the same days are the same draft.
  const toggled = (day: WeekdayCode): readonly WeekdayCode[] =>
    weekdayCodes.filter((code) => days.includes(code) !== (code === day));
  return (
    <Field label="Days" as="span" hint="Choose one or more days.">
      <fieldset className="weekdays">
        <legend className="srOnly">Days of the week</legend>
        {weekdayCodes.map((day) => {
          const selected = days.includes(day);
          return (
            <button
              key={day}
              type="button"
              className={cn("weekday", selected && "weekday-selected")}
              aria-pressed={selected}
              aria-label={weekdayLabels[day]}
              disabled={disabled}
              onClick={() => onChange({ days: toggled(day) })}
            >
              {weekdayLabels[day].slice(0, 2)}
            </button>
          );
        })}
      </fieldset>
    </Field>
  );
}
