/** What can be asked of scheduled runs: by agents with `automation_update`, and by the web app. */
import { z } from "zod";
import { instantSchema } from "./types.js";

const id = z.string().trim().min(1).max(256);
const status = z.enum(["active", "paused"]);

/** When a schedule runs: once at `run_at`, or by an `rrule` that counts from `start_at`. */
const when = {
  run_at: instantSchema
    .optional()
    .describe(
      "For a single run: when, an ISO 8601 instant with its offset, such as 2026-12-26T14:00:00+01:00.",
    ),
  rrule: z
    .string()
    .trim()
    .min(1)
    .max(4_096)
    .optional()
    .describe("For repeated runs: one RRULE line, such as FREQ=WEEKLY;BYDAY=MO,TH;BYHOUR=9."),
  start_at: instantSchema
    .optional()
    .describe(
      "With rrule: when the first run may be due, an ISO 8601 instant with its offset; the rule counts from it. Omit to start at the next minute.",
    ),
  time_zone: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe("The IANA time zone the rule and the times are read in. Omit for this computer's."),
};

const work = {
  name: z.string().trim().min(1).max(200),
  prompt: z.string().trim().min(1).max(20_000),
};

const agent = {
  model: z.string().trim().min(1).max(200).nullable().optional(),
  reasoning_effort: z.string().trim().min(1).max(100).nullable().optional(),
};

const createSchema = z.strictObject({ ...work, ...when, ...agent });

const changesSchema = z.strictObject({
  ...z.object(work).partial().shape,
  ...when,
  status: status.optional(),
  ...agent,
});

export type ScheduleInput = z.infer<typeof createSchema>;
export type ScheduleChanges = z.infer<typeof changesSchema>;
export type ScheduleTimes = Pick<ScheduleInput, keyof typeof when>;

export const automationOperationSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("view"), id: id.optional() }),
  createSchema.extend({ mode: z.literal("create"), kind: z.enum(["cron", "heartbeat"]) }),
  changesSchema.extend({ mode: z.literal("update"), id }),
  z.strictObject({ mode: z.literal("delete"), id }),
]);

export type AutomationOperation = z.infer<typeof automationOperationSchema>;

export const webCreateSchema = createSchema.extend({
  /** The same key asks for the same schedule, so that a create sent twice makes one. */
  idempotency_key: z.string().trim().min(1).max(128),
});

export const webUpdateSchema = changesSchema.extend({
  /** The revision the person was looking at: a change made since is not written over. */
  expected_revision: z.number().int().nonnegative(),
});

export type WebCreate = z.input<typeof webCreateSchema>;
export type WebUpdate = z.input<typeof webUpdateSchema>;
