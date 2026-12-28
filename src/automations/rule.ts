/**
 * A recurrence rule as text: one RRULE line of RFC 5545, its fields, and what
 * Wirebot takes in them. What the rule means is the business of recurrence.ts,
 * how it is said that of words.ts; the web app reads rules with this too.
 */

/** A rule Wirebot does not take. Its message says why, to a person or a model. */
export class RecurrenceError extends Error {
  public override readonly name = "RecurrenceError";
}

/** The fields of an RRULE line, in its order and in capitals, whatever they hold. */
export function ruleFields(rule: string): ReadonlyMap<string, string> {
  const line = rule.trim().replace(/^RRULE:/iu, "");
  if (/[\r\n]/u.test(line)) {
    throw new RecurrenceError("Use one RRULE line, without DTSTART.");
  }
  const fields = new Map<string, string>();
  for (const part of line.split(";")) {
    const [key = "", value = "", ...rest] = part.split("=").map((half) => half.trim());
    if (key.length === 0 || value.length === 0 || rest.length > 0) {
      throw new RecurrenceError(`An RRULE is FIELD=value;FIELD=value, which “${part}” is not.`);
    }
    const name = key.toUpperCase();
    if (fields.has(name)) throw new RecurrenceError(`The RRULE has ${name} twice.`);
    fields.set(name, value.toUpperCase());
  }
  return fields;
}

/** Days of the week as rules name them, from Monday. */
export const weekdayCodes = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
export type WeekdayCode = (typeof weekdayCodes)[number];

export const workdayCodes: readonly WeekdayCode[] = weekdayCodes.slice(0, 5);

/** UNTIL in ISO 8601: a moment, or a date, whose whole day still counts. Undefined for what is neither. */
export function ruleEnd(until: string): string | undefined {
  const match =
    /^(\d{4})-?(\d\d)-?(\d\d)(?:T(\d\d):?(\d\d):?(\d\d)(?:\.\d+)?(Z|[+-]\d\d:\d\d))?$/u.exec(until);
  if (match === null) return undefined;
  const [, year, month, day, hour, minute, second, offset] = match;
  const date = `${year}-${month}-${day}`;
  return hour === undefined ? date : `${date}T${hour}:${minute}:${second}${offset}`;
}

/** What a field may hold: checked here, since rrule-temporal passes over what it does not know. */
interface FieldValues {
  readonly are: string;
  takes(item: string): boolean;
}

/** A whole number of the range. */
function whole(minimum: number, maximum: number): FieldValues["takes"] {
  return (item) => /^\d{1,4}$/u.test(item) && Number(item) >= minimum && Number(item) <= maximum;
}

/** A place among 31, counted from the start, or with a minus from the end: neither has a zeroth. */
function place(item: string): boolean {
  return /^[+-]?\d{1,2}$/u.test(item) && Number(item) !== 0 && Math.abs(Number(item)) <= 31;
}

const frequencies = ["MINUTELY", "HOURLY", "DAILY", "WEEKLY", "MONTHLY", "YEARLY"];
const weekday = weekdayCodes.join("|");
const countedWeekday = new RegExp(`^(?:[+-]?[1-9]\\d?)?(?:${weekday})$`, "u");

const fieldValues: Readonly<Record<string, FieldValues>> = {
  FREQ: {
    are: "MINUTELY, HOURLY, DAILY, WEEKLY, MONTHLY or YEARLY",
    takes: (item) => frequencies.includes(item),
  },
  INTERVAL: { are: "a whole number from 1 to 1440", takes: whole(1, 1_440) },
  COUNT: { are: "a whole number from 1 to 1000", takes: whole(1, 1_000) },
  UNTIL: {
    are: "a UTC time, as 20261231T235959Z, or a date, as 20261231",
    takes: (item) => Number.isFinite(Date.parse(ruleEnd(item) ?? "")),
  },
  BYMINUTE: { are: "minutes from 0 to 59", takes: whole(0, 59) },
  BYHOUR: { are: "hours from 0 to 23", takes: whole(0, 23) },
  BYDAY: {
    are: "weekdays, as MO, or 1MO and -1FR for the first Monday and the last Friday",
    takes: (item) => countedWeekday.test(item),
  },
  BYMONTHDAY: { are: "days from 1 to 31, or from -31 to -1", takes: place },
  BYMONTH: { are: "months from 1 to 12", takes: whole(1, 12) },
  BYSETPOS: { are: "places from 1 to 31, or from -31 to -1", takes: place },
  WKST: {
    are: "a weekday, as MO",
    takes: (item) => weekdayCodes.some((code) => code === item),
  },
};

/** The fields of a rule, once every one is there that must be and is one Wirebot takes. */
export function checkedFields(rule: string): ReadonlyMap<string, string> {
  const fields = ruleFields(rule);
  if (!fields.has("FREQ")) throw new RecurrenceError("The RRULE has no FREQ.");
  for (const [name, value] of fields) checkField(name, value);
  return fields;
}

function checkField(name: string, value: string): void {
  const values = fieldValues[name];
  if (values === undefined) {
    throw new RecurrenceError(
      `Wirebot does not take ${name} in an RRULE, only ${Object.keys(fieldValues).join(", ")}.`,
    );
  }
  for (const item of name.startsWith("BY") ? value.split(",") : [value]) {
    if (!values.takes(item)) {
      throw new RecurrenceError(`${name} takes ${values.are}, not ${item}.`);
    }
  }
}
