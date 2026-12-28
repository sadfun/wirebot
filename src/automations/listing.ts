/** The list of schedules as people see it: its order, and the text `/schedules` answers with. */
import { compactTruncate } from "../shared/text.js";
import type { ManagedSchedule } from "./schedules.js";
import { momentWords } from "./words.js";

/** A reason can be a whole error of an agent's. */
const reasonLength = 300;

/** What runs next first, what is paused last. */
export function inOrder(schedules: readonly ManagedSchedule[]): readonly ManagedSchedule[] {
  return [...schedules].sort(
    (left, right) => place(left).localeCompare(place(right)) || left.name.localeCompare(right.name),
  );
}

function place(schedule: ManagedSchedule): string {
  if (schedule.status === "paused") return "paused";
  // Without a next run, an active one is running its last.
  return schedule.next_run_at ?? "";
}

/** Every schedule in a few lines, as told in the chat `here`. */
export function listingText(schedules: readonly ManagedSchedule[], here: string): string {
  if (schedules.length === 0) {
    return "No scheduled runs yet. Ask me something like “check the build every weekday at 9”.";
  }
  return schedules.map((schedule) => scheduleText(schedule, here)).join("\n\n");
}

/** The chat a schedule speaks in. */
export function chatWords({ chat }: ManagedSchedule): string {
  return chat.title ?? chat.id;
}

function scheduleText(schedule: ManagedSchedule, here: string): string {
  const state = stateWords(schedule);
  return [
    `${schedule.status === "active" ? "▶️" : "⏸"} ${schedule.name}`,
    schedule.when,
    ...(state === undefined ? [] : [state]),
    `Chat: ${chatWords(schedule)}${schedule.chat.id === here ? " (this chat)" : ""}`,
    `ID: ${schedule.id}`,
  ].join("\n");
}

/** What it does now; undefined when it only waits for the one time its words tell. */
function stateWords(schedule: ManagedSchedule): string | undefined {
  const { status, running, reason, next_run_at: next, time_zone: timeZone } = schedule;
  if (running) return "Running now";
  const state = status === "paused" ? "Paused" : "Waiting";
  if (reason !== null) return `${state}: ${compactTruncate(reason, reasonLength)}`;
  if (status === "paused") return state;
  if (schedule.run_at !== undefined) return undefined;
  if (next === null) return "Next: not scheduled";
  // The words before it name the time zone where they tell a time of day.
  const zone = schedule.when.includes(timeZone) ? "" : ` (${timeZone})`;
  return `Next: ${momentWords(next, timeZone)}${zone}`;
}
