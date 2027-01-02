/**
 * A schedule in words, as everyone is told it: `/schedules`, the web app and
 * the agents. What it has no words for it tells as the rule itself.
 */
import {
  checkedFields,
  ruleEnd,
  ruleFields,
  type WeekdayCode,
  weekdayCodes,
  workdayCodes,
} from "./rule.js";
import type { AutomationSchedule, RecurringSchedule } from "./types.js";

type Fields = ReadonlyMap<string, string>;

/** What a rule leaves out, it takes from its start: these are the start's, on the schedule's clock. */
interface Start {
  readonly minute: number;
  readonly hour: number;
  readonly weekday: WeekdayCode;
  readonly day: number;
  readonly month: number;
}

export const weekdayNames = {
  MO: "Monday",
  TU: "Tuesday",
  WE: "Wednesday",
  TH: "Thursday",
  FR: "Friday",
  SA: "Saturday",
  SU: "Sunday",
} as const satisfies Record<WeekdayCode, string>;

const monthNames = [
  ...["January", "February", "March", "April", "May", "June", "July"],
  ...["August", "September", "October", "November", "December"],
];

/** Which of a month's Mondays, by the number a rule gives it. */
const ordinals: Readonly<Record<string, string>> = {
  "1": "first",
  "2": "second",
  "3": "third",
  "4": "fourth",
  "5": "fifth",
  "-1": "last",
};

/** More times or days than this read better as the rule. */
const longestList = 6;

/** “Every weekday at 09:00 (Europe/Berlin)”, “Once, on 26 Dec 2026 at 14:00 (Europe/Berlin)”. */
export function scheduleWords(schedule: AutomationSchedule): string {
  const { timeZone } = schedule;
  if (schedule.type === "once") return onceWords(schedule.runAt, timeZone);
  try {
    return ruleWords(schedule) ?? `${schedule.rrule} (${timeZone})`;
  } catch {
    // A rule still being written, or a time zone that is none.
    return `${schedule.rrule} (${timeZone})`;
  }
}

/** “Sat 26 Dec 2026, 14:00” on the clock of the time zone. */
export function momentWords(instant: string, timeZone: string): string {
  const at = partsOf(instant, timeZone);
  return `${at.weekday} ${at.day} ${at.month} ${at.year}, ${at.hour}:${at.minute}`;
}

/** The moment of a schedule that runs once, as it is written now or was while every schedule had a rule. */
export function runsOnceAt(schedule: AutomationSchedule): string | undefined {
  if (schedule.type === "once") return schedule.runAt;
  const end = ruleEnd(ruleFields(schedule.rrule).get("UNTIL") ?? "");
  // A date is no moment: its rule may come due all that day.
  const endsAtStart =
    end?.includes("T") === true && Date.parse(end) === Date.parse(schedule.startAt);
  return endsAtStart ? schedule.startAt : undefined;
}

function onceWords(instant: string, timeZone: string): string {
  const at = partsOf(instant, timeZone);
  return `Once, on ${at.day} ${at.month} ${at.year} at ${at.hour}:${at.minute} (${timeZone})`;
}

function ruleWords(schedule: RecurringSchedule): string | undefined {
  const { startAt, timeZone } = schedule;
  const onceAt = runsOnceAt(schedule);
  if (onceAt !== undefined) return onceWords(onceAt, timeZone);
  const fields = checkedFields(schedule.rrule);
  const end = ruleEnd(fields.get("UNTIL") ?? "");
  const words = cadenceWords(fields, startOf(startAt, timeZone), timeZone);
  if (words === undefined) return undefined;
  const count = fields.get("COUNT");
  return [
    words,
    ...(end === undefined ? [] : [`until ${endWords(end, timeZone)}`]),
    ...(count === undefined ? [] : [count === "1" ? "for one run" : `for ${count} runs`]),
  ].join(", ");
}

/** How often the rule comes due, without its end; undefined where there are no words for it. */
function cadenceWords(fields: Fields, start: Start, timeZone: string): string | undefined {
  const interval = Number(fields.get("INTERVAL") ?? 1);
  const every = (unit: string): string =>
    interval === 1 ? `Every ${unit}` : `Every ${interval} ${unit}s`;
  const minutes = numbers(fields.get("BYMINUTE")) ?? [start.minute];
  const hours = numbers(fields.get("BYHOUR")) ?? [start.hour];
  const atTimes = `at ${listed(clockTimes(hours, minutes))} (${timeZone})`;
  const saysOnly = (...names: string[]): boolean =>
    [...fields.keys()].every((name) =>
      ["FREQ", "INTERVAL", "UNTIL", "COUNT", ...names].includes(name),
    );
  if (hours.length * minutes.length > longestList) return undefined;

  switch (fields.get("FREQ")) {
    case "MINUTELY":
      return saysOnly() ? every("minute") : undefined;
    case "HOURLY":
      return saysOnly("BYMINUTE")
        ? `${every("hour")} at ${listed(minutes.map((minute) => `:${twoDigits(minute)}`))}`
        : undefined;
    case "DAILY": {
      if (saysOnly("BYHOUR", "BYMINUTE")) return `${every("day")} ${atTimes}`;
      const days = weekdays(fields.get("BYDAY"));
      if (interval > 1 || days === undefined || !saysOnly("BYDAY", "BYHOUR", "BYMINUTE")) {
        return undefined;
      }
      return `Every ${weekdayWords(days)} ${atTimes}`;
    }
    case "WEEKLY": {
      const days = weekdays(fields.get("BYDAY") ?? start.weekday);
      if (days === undefined || !saysOnly("BYDAY", "BYHOUR", "BYMINUTE", "WKST")) return undefined;
      if (interval === 1) return `Every ${weekdayWords(days)} ${atTimes}`;
      // Which days share a week matters only between weeks that are skipped.
      if ((fields.get("WKST") ?? "MO") !== "MO") return undefined;
      return `${every("week")} on ${weekdayWords(days, "every day", "weekdays")} ${atTimes}`;
    }
    case "MONTHLY": {
      const days = monthDayWords(fields, start);
      if (days === undefined || !saysOnly("BYDAY", "BYMONTHDAY", "BYHOUR", "BYMINUTE")) {
        return undefined;
      }
      return `${every("month")} on the ${days} ${atTimes}`;
    }
    case "YEARLY": {
      const dates = yearDates(fields, start);
      if (dates === undefined || !saysOnly("BYMONTH", "BYMONTHDAY", "BYHOUR", "BYMINUTE")) {
        return undefined;
      }
      return `${every("year")} on ${listed(dates)} ${atTimes}`;
    }
    default:
      return undefined;
  }
}

/** “day”, “weekday”, “Monday and Thursday”. */
function weekdayWords(days: readonly WeekdayCode[], all = "day", workdays = "weekday"): string {
  if (days.length === weekdayCodes.length) return all;
  if (days.join() === workdayCodes.join()) return workdays;
  return listed(days.map((day) => weekdayNames[day]));
}

/** “1st and 15th”, “last day”, “first Monday”. */
function monthDayWords(fields: Fields, start: Start): string | undefined {
  const byDay = fields.get("BYDAY");
  if (byDay === undefined) {
    const days = numbers(fields.get("BYMONTHDAY")) ?? [start.day];
    if (days.length > longestList || days.some((day) => day < -1)) return undefined;
    // The last day, -1, reads best at the end.
    const inOrder = [...days].sort((left, right) => (left < 0 ? 1 : right < 0 ? -1 : left - right));
    return listed(inOrder.map((day) => (day < 0 ? "last day" : nth(day))));
  }
  const match = /^\+?(-?\d+)([A-Z]{2})$/u.exec(byDay);
  const ordinal = ordinals[match?.[1] ?? ""];
  const weekday = weekdayCodes.find((code) => code === match?.[2]);
  if (ordinal === undefined || weekday === undefined || fields.has("BYMONTHDAY")) return undefined;
  return `${ordinal} ${weekdayNames[weekday]}`;
}

/** “1 January”, “1 July”. */
function yearDates(fields: Fields, start: Start): readonly string[] | undefined {
  const months = numbers(fields.get("BYMONTH"));
  const days = numbers(fields.get("BYMONTHDAY"));
  // A day without its month is a day of every month.
  if (days !== undefined && months === undefined) return undefined;
  const dates = (months ?? [start.month]).flatMap((month) =>
    (days ?? [start.day]).map((day) => ({ month, day })),
  );
  if (dates.length > longestList || dates.some(({ day }) => day < 0)) return undefined;
  return dates.map(({ month, day }) => `${day} ${monthNames[month - 1]}`);
}

function endWords(end: string, timeZone: string): string {
  // A date is told as written: it is the same day on every clock.
  const at = end.includes("T") ? partsOf(end, timeZone) : partsOf(`${end}T00:00:00Z`, "UTC");
  const date = `${at.day} ${at.month} ${at.year}`;
  return end.includes("T") ? `${date}, ${at.hour}:${at.minute}` : date;
}

function clockTimes(hours: readonly number[], minutes: readonly number[]): readonly string[] {
  return hours.flatMap((hour) =>
    minutes.map((minute) => `${twoDigits(hour)}:${twoDigits(minute)}`),
  );
}

/** The numbers of a rule's list, in order; undefined where the rule has none. */
function numbers(value: string | undefined): readonly number[] | undefined {
  if (value === undefined) return undefined;
  return [...new Set(value.split(",").map(Number))].sort((left, right) => left - right);
}

/** The days of a rule's list, from Monday; undefined when it counts them, as the first Monday. */
function weekdays(value: string | undefined): readonly WeekdayCode[] | undefined {
  const named = value?.split(",") ?? [];
  const days = weekdayCodes.filter((code) => named.includes(code));
  return days.length === new Set(named).size && days.length > 0 ? days : undefined;
}

function startOf(instant: string, timeZone: string): Start {
  const at = partsOf(instant, timeZone, "numeric");
  const weekday = weekdayCodes.find((code) => weekdayNames[code].startsWith(at.weekday ?? "?"));
  if (weekday === undefined) throw new Error(`No weekday is called ${at.weekday}`);
  return {
    minute: Number(at.minute),
    hour: Number(at.hour),
    weekday,
    day: Number(at.day),
    month: Number(at.month),
  };
}

function partsOf(
  instant: string,
  timeZone: string,
  month: "short" | "numeric" = "short",
): Readonly<Partial<Record<Intl.DateTimeFormatPartTypes, string>>> {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month,
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return Object.fromEntries(
    format.formatToParts(new Date(instant)).map((part) => [part.type, part.value]),
  );
}

function nth(day: number): string {
  const suffixes: Readonly<Record<string, string>> = { one: "st", two: "nd", few: "rd" };
  return `${day}${suffixes[new Intl.PluralRules("en", { type: "ordinal" }).select(day)] ?? "th"}`;
}

/** “Monday, Wednesday and Friday”. */
function listed(items: readonly string[]): string {
  return items.length < 2
    ? items.join()
    : `${items.slice(0, -1).join(", ")} and ${items.at(-1) ?? ""}`;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}
