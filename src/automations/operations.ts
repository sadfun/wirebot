/** What the agents' `automation_update` tool and the Mini App can do to scheduled runs. */
import { z } from "zod";
import { instantSchema } from "./types.js";

const reasoningEffortSchema = z.string().trim().min(1).max(100).nullable().optional();
const rruleDescription =
  "One bounded RRULE line using FREQ=MINUTELY, HOURLY, DAILY, or WEEKLY; no DTSTART.";
const startAtSchema = instantSchema
  .optional()
  .describe(
    "When the first run is due, an ISO 8601 instant with its offset; the rule counts from it. Omit to start at the next minute.",
  );

const viewOperationSchema = z.strictObject({
  mode: z.literal("view"),
  id: z.string().trim().min(1).max(256).optional(),
});

const createOperationSchema = z.strictObject({
  mode: z.literal("create"),
  kind: z.enum(["cron", "heartbeat"]),
  name: z.string().trim().min(1).max(200),
  prompt: z.string().trim().min(1).max(20_000),
  rrule: z.string().trim().min(1).max(4_096).describe(rruleDescription),
  start_at: startAtSchema,
  time_zone: z.string().trim().min(1).max(128).optional(),
  model: z.string().trim().min(1).max(200).nullable().optional(),
  reasoning_effort: reasoningEffortSchema,
});

const updateOperationSchema = z.strictObject({
  mode: z.literal("update"),
  id: z.string().trim().min(1).max(256),
  name: z.string().trim().min(1).max(200).optional(),
  prompt: z.string().trim().min(1).max(20_000).optional(),
  rrule: z.string().trim().min(1).max(4_096).describe(rruleDescription).optional(),
  start_at: startAtSchema,
  time_zone: z.string().trim().min(1).max(128).optional(),
  status: z.enum(["active", "paused"]).optional(),
  model: z.string().trim().min(1).max(200).nullable().optional(),
  reasoning_effort: reasoningEffortSchema,
});

const deleteOperationSchema = z.strictObject({
  mode: z.literal("delete"),
  id: z.string().trim().min(1).max(256),
});

export const miniAppCreateScheduleSchema = createOperationSchema
  .omit({ mode: true, kind: true })
  .extend({
    idempotency_key: z.string().trim().min(1).max(128),
  });

export const miniAppUpdateScheduleSchema = updateOperationSchema
  .omit({ mode: true, id: true })
  .extend({ expected_revision: z.number().int().nonnegative() })
  .refine(
    (operation) =>
      operation.name !== undefined ||
      operation.prompt !== undefined ||
      operation.rrule !== undefined ||
      operation.start_at !== undefined ||
      operation.time_zone !== undefined ||
      operation.status !== undefined ||
      operation.model !== undefined ||
      operation.reasoning_effort !== undefined,
    { message: "At least one schedule change is required" },
  );

export const automationOperationSchema = z.discriminatedUnion("mode", [
  viewOperationSchema,
  createOperationSchema,
  updateOperationSchema,
  deleteOperationSchema,
]);

export type AutomationOperation = z.infer<typeof automationOperationSchema>;
export type CreateOperation = z.infer<typeof createOperationSchema>;
export type UpdateOperation = z.infer<typeof updateOperationSchema>;
