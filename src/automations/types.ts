/** What a schedule and its runs are, as the store keeps them. */
import { z } from "zod";
import type { ProviderReference } from "../core/channel.js";

export type { ProviderReference } from "../core/channel.js";

const isoInstant = z.iso.datetime({ offset: true });

/** A moment in ISO 8601, with its offset from UTC. */
export const instantSchema = z
  .string()
  .refine(
    (value) => isoInstant.safeParse(value).success,
    "Expected an ISO 8601 instant with its UTC offset, as 2026-12-26T14:00:00Z",
  );

export interface RecurringSchedule {
  readonly type: "recurring";
  readonly rrule: string;
  /** The first moment a run may be due, which the rule counts from. */
  readonly startAt: string;
  readonly timeZone: string;
}

interface OneOffSchedule {
  readonly type: "once";
  readonly runAt: string;
  /** Whose clock its time is told by. */
  readonly timeZone: string;
}

export type AutomationSchedule = RecurringSchedule | OneOffSchedule;

export interface AutomationDefinition {
  readonly id: string;
  readonly owner: ProviderReference;
  readonly conversation: ProviderReference;
  readonly deliveryTarget: ProviderReference;
  readonly name: string;
  readonly prompt: string;
  readonly status: "active" | "paused";
  readonly schedule: AutomationSchedule;
  /** The session every run continues (a heartbeat's); null starts one afresh for each. */
  readonly threadId: string | null;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  /** None while it is paused, and while its last run is under way. */
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly deferredUntil: string | null;
  /** Why a run that is due waits, or why Wirebot paused the schedule. */
  readonly deferralReason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Counts the changes people and agents made; its runs change nothing they wrote. */
  readonly revision: number;
}

export interface AutomationRun {
  readonly id: string;
  readonly automationId: string;
  readonly scheduledFor: string;
  readonly status: "running" | "succeeded" | "failed" | "interrupted";
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly threadId: string | null;
  readonly error: string | null;
}
