/**
 * What the schedule editor holds while a schedule is written: read from a
 * schedule, checked, and turned into what the API takes. The rules people
 * pick by hand are the presets here; any other is the custom RRULE.
 */
import type { ScheduleTimes } from "../automations/operations.js";
import {
  checkedFields,
  ruleFields,
  type WeekdayCode,
  weekdayCodes,
  workdayCodes,
} from "../automations/rule.js";
import type { ManagedSchedule } from "../automations/schedules.js";
import { runsOnceAt, scheduleWords } from "../automations/words.js";
import { messageOf } from "./shared.js";

export type Cadence = "minutely" | "hourly" | "daily" | "weekdays" | "weekly" | "custom";

export interface ScheduleDraft {
  readonly name: string;
  readonly prompt: string;
  readonly runs: "once" | "repeatedly";
  /** The day of a single run, as 2026-12-26. */
  readonly date: string;
  /** The time of day of a single run and of the daily and weekly ones, as 14:00. */
  readonly time: string;
  readonly cadence: Cadence;
  readonly interval: string;
  /** Which minute of its hours an hourly one runs at. */
  readonly minute: string;
  readonly days: readonly WeekdayCode[];
  readonly customRule: string;
  readonly timeZone: string;
}

const presets: readonly Cadence[] = ["minutely", "hourly", "daily", "weekdays", "weekly"];
const atTimeOfDay: ReadonlySet<Cadence> = new Set(["daily", "weekdays", "weekly"]);
export const maximumInterval = 1_440;
const hourMs = 3_600_000;

export function newDraft(): ScheduleDraft {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const nextHour = new Date((Math.floor(Date.now() / hourMs) + 1) * hourMs);
  return {
    name: "",
    prompt: "",
    runs: "repeatedly",
    ...clockAt(nextHour.toISOString(), timeZone),
    cadence: "daily",
    interval: "1",
    minute: "0",
    days: ["MO"],
    customRule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
    timeZone,
  };
}

export function draftOf(schedule: ManagedSchedule): ScheduleDraft {
  const { name, prompt, time_zone: timeZone } = schedule;
  const draft = { ...newDraft(), name, prompt, timeZone };
  const onceAt = runsOnceAt(savedTimes(schedule));
  if (onceAt !== undefined) return { ...draft, runs: "once", ...clockAt(onceAt, timeZone) };
  return schedule.rrule === undefined ? draft : { ...draft, ...cadenceOf(schedule.rrule, draft) };
}

/** Whether both would run at the same times. */
export function sameTimes(left: ScheduleDraft, right: ScheduleDraft): boolean {
  const times = ({ name: _, prompt: __, ...rest }: ScheduleDraft): string => JSON.stringify(rest);
  return times(left) === times(right);
}

/** What keeps the task from being saved. */
export function taskProblem(draft: ScheduleDraft): string | undefined {
  if (draft.name.trim().length === 0) return "Add a schedule name.";
  if (draft.prompt.trim().length === 0) return "Add instructions for Wirebot.";
  return undefined;
}

/** What keeps the times from being saved. Whether a custom rule ever comes due, the server says. */
export function timesProblem(draft: ScheduleDraft): string | undefined {
  if (!isTimeZone(draft.timeZone.trim())) {
    return "Give the time zone by its IANA name, such as Europe/Warsaw.";
  }
  if (draft.runs === "once") {
    // A year may be typed with more digits than a moment is written with.
    if (!/^\d{4}-\d\d-\d\d$/u.test(draft.date) || draft.time.length === 0) {
      return "Choose a day and a time.";
    }
    return Date.parse(runAt(draft)) > Date.now()
      ? undefined
      : "That time has passed. Choose one to come.";
  }
  if (draft.cadence === "custom") {
    return draft.customRule.trim().length === 0 ? "Add an RRULE." : ruleProblem(draft.customRule);
  }
  if (draft.cadence !== "weekdays" && !isWhole(draft.interval, 1, maximumInterval)) {
    return `The repeat interval must be a whole number from 1 to ${maximumInterval}.`;
  }
  if (draft.cadence === "hourly" && !isWhole(draft.minute, 0, 59)) {
    return "Choose a minute from 0 to 59.";
  }
  if (atTimeOfDay.has(draft.cadence) && draft.time.length === 0) return "Choose a time.";
  if (draft.cadence === "weekly" && draft.days.length === 0) return "Choose at least one day.";
  return undefined;
}

function ruleProblem(rule: string): string | undefined {
  try {
    checkedFields(rule);
    return undefined;
  } catch (error) {
    return messageOf(error);
  }
}

/** The times as the API takes them, of a draft that has no problem with them. */
export function timesOf(draft: ScheduleDraft): ScheduleTimes {
  const timeZone = draft.timeZone.trim();
  return draft.runs === "once"
    ? { run_at: runAt(draft), time_zone: timeZone }
    : { rrule: ruleOf(draft), time_zone: timeZone };
}

/** “Runs every weekday at 09:00 (Europe/Berlin).”, or what is still wrong with the times. */
export function timesText(draft: ScheduleDraft, startAt: string | undefined): string {
  const problem = timesProblem(draft);
  if (problem !== undefined) return problem;
  const timeZone = draft.timeZone.trim();
  if (draft.runs === "once") {
    return runsText(scheduleWords({ type: "once", runAt: runAt(draft), timeZone }));
  }
  const rrule = ruleOf(draft);
  const start = startAt ?? new Date().toISOString();
  return runsText(scheduleWords({ type: "recurring", rrule, startAt: start, timeZone }));
}

function runsText(words: string): string {
  // What has no words is told as the rule, which keeps its capitals.
  return /^(?:Every|Once)\b/u.test(words)
    ? `Runs ${words.charAt(0).toLowerCase()}${words.slice(1)}.`
    : `Runs by the rule ${words}.`;
}

function savedTimes(schedule: ManagedSchedule): Parameters<typeof runsOnceAt>[0] {
  const timeZone = schedule.time_zone;
  return schedule.rrule === undefined
    ? { type: "once", runAt: schedule.run_at, timeZone }
    : { type: "recurring", rrule: schedule.rrule, startAt: schedule.start_at, timeZone };
}

/** The preset a rule is written by, with what is chosen in it; the custom rule when it is none's. */
function cadenceOf(rule: string, draft: ScheduleDraft): Partial<ScheduleDraft> {
  const fields = ruleFields(rule);
  const hour = fields.get("BYHOUR");
  const minute = fields.get("BYMINUTE");
  const named = fields.get("BYDAY")?.split(",") ?? [];
  const days = weekdayCodes.filter((day) => named.includes(day));
  const chosen = {
    interval: fields.get("INTERVAL") ?? "1",
    minute: minute ?? draft.minute,
    time:
      hour === undefined || minute === undefined
        ? draft.time
        : `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`,
    days: days.length === 0 ? draft.days : days,
  };
  const cadence = presets.find(
    (preset) => spelling(ruleOf({ ...draft, ...chosen, cadence: preset })) === spelling(rule),
  );
  return cadence === undefined
    ? { cadence: "custom", customRule: rule }
    : { ...chosen, cadence, customRule: rule };
}

function ruleOf(draft: ScheduleDraft): string {
  const interval = Number(draft.interval) === 1 ? "" : `;INTERVAL=${Number(draft.interval)}`;
  const [atHour, atMinute] = draft.time.split(":").map(Number);
  const atTime = `BYHOUR=${atHour};BYMINUTE=${atMinute}`;
  switch (draft.cadence) {
    case "minutely":
      return `FREQ=MINUTELY${interval}`;
    case "hourly":
      return `FREQ=HOURLY${interval};BYMINUTE=${Number(draft.minute)}`;
    case "daily":
      return `FREQ=DAILY${interval};${atTime}`;
    case "weekdays":
      return `FREQ=WEEKLY;BYDAY=${workdayCodes.join()};${atTime}`;
    case "weekly":
      return `FREQ=WEEKLY${interval};BYDAY=${weekdayCodes.filter((day) => draft.days.includes(day)).join()};${atTime}`;
    case "custom":
      return draft.customRule.trim();
  }
}

/** A rule written one way, by which two are told to be the same. */
function spelling(rule: string): string {
  return [...ruleFields(rule)]
    .filter(([name, value]) => name !== "INTERVAL" || Number(value) !== 1)
    .map(([name, value]) => {
      const values = value.split(",").map((each) => (/^\d+$/u.test(each) ? Number(each) : each));
      return `${name}=${values.sort().join()}`;
    })
    .sort()
    .join(";");
}

/** The moment of a single run: when the clock of its time zone shows its day and time. */
function runAt({ date, time, timeZone }: ScheduleDraft): string {
  const zone = timeZone.trim();
  const shown = Date.parse(`${date}T${time}Z`);
  const offsetAt = (moment: number): number => {
    const clock = clockAt(new Date(moment).toISOString(), zone);
    return Date.parse(`${clock.date}T${clock.time}Z`) - moment;
  };
  // Around a change of the clocks, the first moment's offset may not be the run's.
  return new Date(shown - offsetAt(shown - offsetAt(shown))).toISOString();
}

/** What the clock of a time zone shows at a moment, as date and time inputs take it. */
function clockAt(instant: string, timeZone: string): Pick<ScheduleDraft, "date" | "time"> {
  // Swedish writes a date and a time as the inputs do: 2026-12-26 14:00.
  const [date = "", time = ""] = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    dateStyle: "short",
    timeStyle: "short",
  })
    .format(new Date(instant))
    .split(" ");
  // A year being typed is one of the first centuries, which is told without its zeros.
  return { date: date.padStart(10, "0"), time };
}

function isTimeZone(name: string): boolean {
  try {
    return name.length > 0 && new Intl.DateTimeFormat("en", { timeZone: name }) !== undefined;
  } catch {
    return false;
  }
}

function isWhole(value: string, minimum: number, maximum: number): boolean {
  return /^\d{1,4}$/u.test(value) && Number(value) >= minimum && Number(value) <= maximum;
}
