/** What a schedule and its runs are, as the store keeps them. */
import { z } from "zod";
import { providerReferenceSchema } from "../core/channel.js";

export type { ProviderReference } from "../core/channel.js";

const identifierSchema = z.string().trim().min(1).max(256);

const isoInstant = z.iso.datetime({ offset: true });

/** A moment in ISO 8601, with its offset from UTC. */
export const instantSchema = z
  .string()
  .refine(
    (value) => isoInstant.safeParse(value).success,
    "Expected an ISO 8601 instant with its UTC offset, as 2026-12-26T14:00:00Z",
  );

/** The longest reason and the longest error the store keeps. */
export const maximumReason = 1_000;
export const maximumError = 20_000;

const timeZoneSchema = z.string().trim().min(1).max(128);

const recurringScheduleSchema = z.strictObject({
  /** Missing in what Wirebot stored while every schedule had a rule. */
  type: z.literal("recurring").default("recurring"),
  rrule: z.string().trim().min(1).max(4_096),
  /** The first moment a run may be due, which the rule counts from. */
  startAt: instantSchema,
  timeZone: timeZoneSchema,
});

const oneOffScheduleSchema = z.strictObject({
  type: z.literal("once"),
  runAt: instantSchema,
  /** Whose clock its time is told by. */
  timeZone: timeZoneSchema,
});

export type RecurringSchedule = z.infer<typeof recurringScheduleSchema>;
export type AutomationSchedule = RecurringSchedule | z.infer<typeof oneOffScheduleSchema>;

const automationScheduleSchema: z.ZodType<AutomationSchedule> = z.union([
  recurringScheduleSchema,
  oneOffScheduleSchema,
]);

export const automationDefinitionSchema = z.strictObject({
  id: identifierSchema,
  owner: providerReferenceSchema,
  conversation: providerReferenceSchema,
  deliveryTarget: providerReferenceSchema,
  name: z.string().trim().min(1).max(200),
  prompt: z.string().trim().min(1).max(20_000),
  status: z.enum(["active", "paused"]),
  schedule: automationScheduleSchema,
  /** The session every run continues (a heartbeat's); null starts one afresh for each. */
  threadId: identifierSchema.nullable(),
  model: z.string().min(1).nullable(),
  reasoningEffort: z.string().min(1).nullable(),
  /** None while it is paused, and while its last run is under way. */
  nextRunAt: instantSchema.nullable(),
  lastRunAt: instantSchema.nullable(),
  deferredUntil: instantSchema.nullable(),
  /** Why a run that is due waits, or why Wirebot paused the schedule. */
  deferralReason: z.string().max(maximumReason).nullable(),
  createdAt: instantSchema,
  updatedAt: instantSchema,
  /** Counts the changes people and agents made; its runs change nothing they wrote. */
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
  error: z.string().max(maximumError).nullable(),
});

export type AutomationRun = z.infer<typeof automationRunSchema>;
