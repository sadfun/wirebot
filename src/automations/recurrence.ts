/**
 * When a schedule runs next. The calendar is the work of rrule-temporal, which
 * follows RFC 5545 in the schedule's time zone; what is here keeps that work
 * short, whatever the rule.
 */
/// <reference lib="esnext.temporal" />
import { RRuleTemporal } from "rrule-temporal";
import { checkedFields, RecurrenceError, ruleEnd } from "./rule.js";
import type { AutomationSchedule, RecurringSchedule } from "./types.js";

/** How far the library looks for a run before it gives up: 29 February is 8 years of days away at most. */
const searchBounds = { maxIterations: 3_000, maxCandidateEvaluations: 30_000 };

/** The last year an instant in ISO 8601 can name in four digits, as the store keeps them. */
const lastYear = 9_999;

/** The schedule's first run after `after`; null when it has none. */
export function nextRun(schedule: AutomationSchedule, after: Date): Date | null {
  requireTimeZone(schedule.timeZone);
  if (schedule.type === "once") {
    const at = new Date(schedule.runAt);
    return at > after ? at : null;
  }
  const rule = checkedRule(schedule.rrule);
  try {
    const next = search(schedule, rule, after);
    return next === null || next.year > lastYear ? null : new Date(next.epochMilliseconds);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new RecurrenceError(
      error.message.startsWith("Maximum ")
        ? "This RRULE never comes due, or reaches too far ahead to work out. Use a simpler one, or a smaller COUNT."
        : `This RRULE cannot be worked out: ${error.message}`,
    );
  }
}

function search(
  schedule: RecurringSchedule,
  rule: string,
  after: Date,
): Temporal.ZonedDateTime | null {
  const dtstart = Temporal.Instant.from(schedule.startAt).toZonedDateTimeISO(schedule.timeZone);
  const recurrence = new RRuleTemporal({ rruleString: rule, dtstart, ...searchBounds });
  if (recurrence.options().count === undefined) return recurrence.next(after);
  // A count is walked whole each time: a rule whose last runs are out of
  // reach is refused when it is made, not in the middle of its course.
  return recurrence.all().find((run) => run.epochMilliseconds > after.getTime()) ?? null;
}

/** The rule as the library reads it, once every field is one Wirebot takes. */
function checkedRule(rrule: string): string {
  return [...checkedFields(rrule)]
    .map(([name, value]) => `${name}=${name === "UNTIL" ? standardUntil(value) : value}`)
    .join(";");
}

/** UNTIL as RFC 5545 writes it; ISO 8601 is taken too, as agents write one. */
function standardUntil(value: string): string {
  const end = ruleEnd(value) ?? value;
  const inUtc = end.includes("T") ? new Date(end).toISOString() : end;
  return inUtc.replace(/[-:]|\.\d+/gu, "");
}

function requireTimeZone(timeZone: string): void {
  try {
    Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(timeZone);
  } catch {
    throw new RecurrenceError(`There is no time zone “${timeZone}”; give one as Europe/Berlin.`);
  }
}
