import { z } from "zod";
import { providerReferenceSchema } from "../core/channel.js";

export type { ProviderReference } from "../core/channel.js";

const identifierSchema = z.string().trim().min(1).max(256);

export const instantSchema = z
  .string()
  .refine(
    (value) => isStrictIsoInstant(value),
    "Expected an ISO 8601 instant with an explicit UTC offset",
  );

export function isStrictIsoInstant(value: string): boolean {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|([+-])(\d{2}):(\d{2}))$/.exec(
      value,
    );
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[7] === "Z" ? 0 : Number(match[9]);
  const offsetMinute = match[7] === "Z" ? 0 : Number(match[10]);
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInMonth(year, month) &&
    hour >= 0 &&
    hour <= 23 &&
    minute >= 0 &&
    minute <= 59 &&
    second >= 0 &&
    second <= 59 &&
    offsetHour >= 0 &&
    offsetHour <= 23 &&
    offsetMinute >= 0 &&
    offsetMinute <= 59 &&
    Number.isFinite(Date.parse(value))
  );
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

const automationScheduleSchema = z.strictObject({
  rrule: z.string().trim().min(1).max(4_096),
  startAt: instantSchema,
  timeZone: z.string().trim().min(1).max(128),
});

export type AutomationSchedule = z.infer<typeof automationScheduleSchema>;

export const automationDefinitionSchema = z.strictObject({
  id: identifierSchema,
  owner: providerReferenceSchema,
  conversation: providerReferenceSchema,
  deliveryTarget: providerReferenceSchema,
  name: z.string().trim().min(1).max(200),
  prompt: z.string().trim().min(1).max(20_000),
  status: z.enum(["active", "paused"]),
  schedule: automationScheduleSchema,
  /** null starts a fresh thread on every run; otherwise each run continues this thread. */
  threadId: identifierSchema.nullable(),
  model: z.string().min(1).nullable(),
  reasoningEffort: z.string().min(1).nullable(),
  nextRunAt: instantSchema.nullable(),
  lastRunAt: instantSchema.nullable(),
  deferredUntil: instantSchema.nullable(),
  deferralReason: z.string().max(1_000).nullable(),
  createdAt: instantSchema,
  updatedAt: instantSchema,
  revision: z.number().int().nonnegative(),
});

export type AutomationDefinition = z.infer<typeof automationDefinitionSchema>;

export const automationRunSchema = z.strictObject({
  id: identifierSchema,
  automationId: identifierSchema,
  scheduledFor: instantSchema,
  status: z.enum(["running", "succeeded", "failed", "interrupted"]),
  startedAt: instantSchema,
  finishedAt: instantSchema.nullable(),
  threadId: identifierSchema.nullable(),
  error: z.string().max(20_000).nullable(),
});

export type AutomationRun = z.infer<typeof automationRunSchema>;

export interface AutomationRunCompletion {
  readonly status: "succeeded" | "failed" | "interrupted";
  readonly finishedAt: string;
  readonly error?: string;
}
