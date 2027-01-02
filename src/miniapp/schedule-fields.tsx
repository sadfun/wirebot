/** The fields of the schedule editor: the task, and when it runs. */
import { CalendarClock } from "lucide-react";
import type { ReactElement } from "react";
import { type WeekdayCode, weekdayCodes } from "../automations/rule.js";
import type { ManagedSchedule } from "../automations/schedules.js";
import { weekdayNames } from "../automations/words.js";
import { ExpandableTextarea } from "./dialogs.js";
import { useDesktop } from "./layout.js";
import { type Cadence, maximumInterval, type ScheduleDraft, timesText } from "./schedule-draft.js";
import { Choices, Field, SectionLabel, Segmented, TextField } from "./ui.js";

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

const weekdayOptions = weekdayCodes.map((day) => ({
  value: day,
  label: weekdayNames[day].slice(0, 2),
  name: weekdayNames[day],
}));

interface ScheduleFieldsProps {
  readonly draft: ScheduleDraft;
  /** The schedule being edited; none for a new one. */
  readonly schedule: ManagedSchedule | undefined;
  readonly disabled: boolean;
  readonly onChange: (changes: Partial<ScheduleDraft>) => void;
}

type DraftProps = Pick<ScheduleFieldsProps, "draft" | "disabled" | "onChange">;
type DraftText = Exclude<keyof ScheduleDraft, "runs" | "cadence" | "days">;

/** What a field that holds this text of the draft shows and does. */
const textOf = ({ draft, disabled, onChange }: DraftProps, key: DraftText) => ({
  value: draft[key],
  disabled,
  onValueChange: (value: string): void => onChange({ [key]: value }),
});

export function ScheduleFields(props: ScheduleFieldsProps): ReactElement {
  const { draft, schedule, disabled, onChange } = props;
  const desktop = useDesktop();
  return (
    <>
      <SectionLabel>Task</SectionLabel>
      <TextField
        id="schedule-name"
        label="Name"
        maxLength={200}
        autoComplete="off"
        placeholder="Daily project check"
        {...textOf(props, "name")}
      />
      <Field label="Instructions" htmlFor="schedule-prompt" hint={promptHint(schedule)}>
        <ExpandableTextarea
          id="schedule-prompt"
          className="control-prompt"
          label="schedule instructions"
          maxLength={20_000}
          rows={desktop ? 5 : 4}
          placeholder="Check the repository for failed CI runs and summarize anything actionable."
          {...textOf(props, "prompt")}
        />
      </Field>
      <SectionLabel>When</SectionLabel>
      <Segmented
        label="Runs"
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
      <div className="notice notice-large tone-accent">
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

function OnceFields(props: DraftProps): ReactElement {
  return (
    <>
      <div className="fieldRow fieldRow-day">
        <TextField
          id="schedule-date"
          label="Day"
          type="date"
          // Without it the year takes six digits before the caret moves on.
          max="9999-12-31"
          {...textOf(props, "date")}
        />
        <TimeField {...props} />
      </div>
      <TimeZoneField {...props} />
    </>
  );
}

function RepeatFields(props: DraftProps): ReactElement {
  const { draft, disabled, onChange } = props;
  const { cadence } = draft;
  const unit = intervalUnits[cadence];
  return (
    <>
      <Field label="Repeats">
        <Choices
          className="chips"
          label="Repeats"
          options={cadenceOptions}
          chosen={[cadence]}
          disabled={disabled}
          onPick={(picked) => onChange({ cadence: picked })}
        />
      </Field>
      {unit === undefined ? undefined : (
        <TextField
          id="schedule-interval"
          label="Every"
          unit={Number(draft.interval) === 1 ? unit : `${unit}s`}
          type="number"
          inputMode="numeric"
          min={1}
          max={maximumInterval}
          {...textOf(props, "interval")}
        />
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
            rows={3}
            maxLength={4_096}
            spellCheck={false}
            {...textOf(props, "customRule")}
          />
        </Field>
      ) : undefined}
    </>
  );
}

function TimeField(props: DraftProps): ReactElement {
  return <TextField id="schedule-time" label="Time" type="time" {...textOf(props, "time")} />;
}

function MinuteField(props: DraftProps): ReactElement {
  return (
    <TextField
      id="schedule-minute"
      label="At minute"
      type="number"
      inputMode="numeric"
      min={0}
      max={59}
      {...textOf(props, "minute")}
    />
  );
}

function TimeZoneField(props: DraftProps): ReactElement {
  return (
    <TextField
      id="schedule-time-zone"
      label="Time zone"
      maxLength={128}
      autoComplete="off"
      spellCheck={false}
      placeholder="Europe/Warsaw"
      {...textOf(props, "timeZone")}
    />
  );
}

function WeekdaysField({ draft, disabled, onChange }: DraftProps): ReactElement {
  const { days } = draft;
  // In the week's order, so that the same days are the same draft.
  const toggled = (day: WeekdayCode): readonly WeekdayCode[] =>
    weekdayCodes.filter((code) => days.includes(code) !== (code === day));
  return (
    <Field label="Days" hint="Choose one or more days.">
      <Choices
        className="weekdays"
        label="Days of the week"
        options={weekdayOptions}
        chosen={days}
        disabled={disabled}
        onPick={(day) => onChange({ days: toggled(day) })}
      />
    </Field>
  );
}
