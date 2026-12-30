/**
 * The schedules and their runs on disk. A change is made whole or not at all,
 * and what is written was checked to be readable: a file that is not keeps
 * Wirebot from starting.
 */
import { z } from "zod";
import { JsonStore } from "../shared/json-store.js";
import type { Logger } from "../shared/logger.js";
import { truncate } from "../shared/text.js";
import {
  type AutomationDefinition,
  type AutomationRun,
  automationDefinitionSchema,
  automationRunSchema,
  maximumError,
  maximumReason,
} from "./types.js";

const automationsSchema = z.record(z.string(), automationDefinitionSchema);
const runsSchema = z.record(z.string(), automationRunSchema);

const currentSchema = z.strictObject({
  version: z.literal(2),
  automations: automationsSchema,
  runs: runsSchema,
  /** One-offs that ran and left the list: a message of such a run still leads back to its session. */
  finished: automationsSchema,
});

type StoredState = z.infer<typeof currentSchema>;

/**
 * Up to 0.5, Wirebot posted a run's result as each schedule's notification
 * policy said, and kept what it posted. A run now decides that itself.
 */
const resultEraSchema = z
  .strictObject({
    version: z.literal(1),
    automations: z.record(
      z.string(),
      automationDefinitionSchema.extend({ notificationPolicy: z.string() }),
    ),
    runs: runsSchema,
    notifications: z.record(z.string(), z.unknown()),
  })
  .transform(
    ({ automations, runs }): StoredState => ({
      version: 2,
      automations: Object.fromEntries(
        Object.entries(automations).map(([id, { notificationPolicy: _, ...automation }]) => [
          id,
          automation,
        ]),
      ),
      runs,
      finished: {},
    }),
  );

const maximumRunsPerAutomation = 100;
const maximumFinished = 100;

/** The start of a run: the schedule moves on to its next, or to none. */
export interface AutomationRunClaim {
  readonly run: AutomationRun;
  readonly nextRunAt: string | null;
  /** Why there is no next one, where it is not that the rule has ended. */
  readonly reason?: string | undefined;
}

/** A run and the schedule it is of, which may be a one-off that is over. */
export interface RunOfSchedule {
  readonly run: AutomationRun;
  readonly automation: AutomationDefinition;
}

/** Why a run did not get to its end when Wirebot stopped under it. */
export const interruptedReason = "Wirebot restarted before it was done.";

export type AutomationRunOutcome =
  | { readonly status: "succeeded" }
  | { readonly status: "failed" | "interrupted"; readonly error: string };

export class AutomationStore extends JsonStore<StoredState> {
  public constructor(path: string, logger: Logger) {
    super(
      path,
      z.union([currentSchema, resultEraSchema]),
      { version: 2, automations: {}, runs: {}, finished: {} },
      logger,
      "Could not load automation state",
      "throw",
    );
  }

  public getAutomation(id: string): AutomationDefinition | undefined {
    return clone(this.state.automations[id]);
  }

  public listAutomations(): AutomationDefinition[] {
    return Object.values(this.state.automations)
      .map((automation) => clone(automation))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  public listDueAutomations(at: Date): AutomationDefinition[] {
    const due = (instant: string): boolean => Date.parse(instant) <= at.getTime();
    return Object.values(this.state.automations)
      .filter(
        ({ status, nextRunAt, deferredUntil }) =>
          status === "active" &&
          nextRunAt !== null &&
          due(nextRunAt) &&
          (deferredUntil === null || due(deferredUntil)),
      )
      .map((automation) => clone(automation))
      .sort((left, right) => (left.nextRunAt ?? "").localeCompare(right.nextRunAt ?? ""));
  }

  /** Whether a run of the schedule is under way. */
  public isRunning(id: string): boolean {
    return Object.values(this.state.runs).some(
      (run) => run.automationId === id && run.status === "running",
    );
  }

  public async putAutomation(automation: AutomationDefinition): Promise<void> {
    const kept = automationDefinitionSchema.parse(automation);
    await this.mutate((draft) => {
      draft.automations[kept.id] = kept;
    });
  }

  public async updateAutomation(
    id: string,
    update: (current: AutomationDefinition) => AutomationDefinition,
  ): Promise<AutomationDefinition | undefined> {
    return await this.mutate((draft) => {
      const current = draft.automations[id];
      if (current === undefined) return undefined;
      const updated = automationDefinitionSchema.parse(update(current));
      draft.automations[id] = updated;
      return updated;
    });
  }

  /** Removes the automation along with all of its runs. */
  public async deleteAutomation(id: string): Promise<boolean> {
    return await this.mutate((draft) => {
      if (draft.automations[id] === undefined) return false;
      delete draft.automations[id];
      deleteRuns(draft, id);
      return true;
    });
  }

  /**
   * Take a due run: its record is made and its schedule moves on, in one step.
   * Answers with the schedule as it is now, or with nothing when it was
   * changed, paused or deleted since it was found due.
   */
  public async claimRun(claim: AutomationRunClaim): Promise<AutomationDefinition | undefined> {
    const { run } = claim;
    return await this.mutate((draft) => {
      const automation = draft.automations[run.automationId];
      if (automation?.status !== "active" || automation.nextRunAt !== run.scheduledFor) {
        return undefined;
      }
      const claimed: AutomationDefinition = {
        ...automation,
        nextRunAt: claim.nextRunAt,
        lastRunAt: run.startedAt,
        deferredUntil: null,
        deferralReason: storedReason(claim.reason),
      };
      draft.automations[automation.id] = claimed;
      draft.runs[run.id] = run;
      pruneRuns(draft, automation.id);
      return claimed;
    });
  }

  /** Let a due run wait. */
  public async deferDue(
    id: string,
    expectedNextRunAt: string,
    until: Date,
    reason: string,
  ): Promise<void> {
    await this.mutate((draft) => {
      const automation = draft.automations[id];
      if (automation?.nextRunAt !== expectedNextRunAt) return;
      draft.automations[id] = {
        ...automation,
        deferredUntil: until.toISOString(),
        deferralReason: storedReason(reason),
      };
    });
  }

  /** Stop a schedule whose run is due and may not start. */
  public async pauseDue(id: string, expectedNextRunAt: string, reason: string): Promise<void> {
    await this.mutate((draft) => {
      const automation = draft.automations[id];
      if (automation?.nextRunAt !== expectedNextRunAt) return;
      draft.automations[id] = paused(automation, reason);
    });
  }

  public findRun(id: string): RunOfSchedule | undefined {
    const run = this.state.runs[id];
    if (run === undefined) return undefined;
    const automation =
      this.state.automations[run.automationId] ?? this.state.finished[run.automationId];
    return automation === undefined ? undefined : clone({ run, automation });
  }

  /** Keep the session a run works in, once it has one. */
  public async recordRunSession(id: string, threadId: string): Promise<void> {
    await this.mutate((draft) => {
      const run = draft.runs[id];
      if (run?.status === "running") draft.runs[id] = { ...run, threadId };
    });
  }

  public async completeRun(id: string, outcome: AutomationRunOutcome): Promise<void> {
    await this.mutate((draft) => {
      if (draft.runs[id]?.status === "running") finish(draft, id, outcome);
    });
  }

  /** The runs that Wirebot left under way as it stopped, with their schedules. */
  public runsUnderWay(): readonly RunOfSchedule[] {
    const { runs, automations } = this.state;
    return clone(
      Object.values(runs).flatMap((run) => {
        const automation = automations[run.automationId];
        return run.status !== "running" || automation === undefined ? [] : [{ run, automation }];
      }),
    );
  }

  /**
   * End those of them that do not go on, and answer with them and their
   * schedules as they were. One without a session had not begun: it is due
   * again, and not among them.
   */
  public async recoverInterruptedRuns(
    goOn: ReadonlySet<string>,
  ): Promise<readonly RunOfSchedule[]> {
    const left = this.runsUnderWay().filter(({ run }) => !goOn.has(run.id));
    return await this.mutate((draft) =>
      left.filter(({ run, automation }) => {
        if (run.threadId === null && isAsClaimed(automation, run)) {
          delete draft.runs[run.id];
          draft.automations[automation.id] = { ...automation, nextRunAt: run.scheduledFor };
          return false;
        }
        finish(draft, run.id, { status: "interrupted", error: interruptedReason });
        return true;
      }),
    );
  }

  /**
   * Runs a synchronous mutation against a private draft and persists it. The
   * persisted copy is re-cloned so state never aliases caller-held objects.
   */
  private async mutate<T>(operation: (draft: StoredState) => T): Promise<T> {
    const draft = clone(this.state);
    const result = operation(draft);
    await this.persist(clone(draft));
    return result;
  }
}

/** Whether a schedule has the times that a run's claim left it with: nobody changed it since, or it has none. */
function isAsClaimed(automation: AutomationDefinition, run: AutomationRun): boolean {
  if (automation.status !== "active") return false;
  return automation.nextRunAt === null || automation.updatedAt <= run.startedAt;
}

/** Record how a run ended, and with it what becomes of a schedule that has no other to come. */
function finish(draft: StoredState, runId: string, outcome: AutomationRunOutcome): void {
  const run = draft.runs[runId];
  if (run === undefined) return;
  draft.runs[runId] = {
    ...run,
    status: outcome.status,
    finishedAt: new Date().toISOString(),
    error: outcome.status === "succeeded" ? null : truncate(outcome.error, maximumError),
  };
  const automation = draft.automations[run.automationId];
  if (automation?.schedule.type === "recurring") {
    if (automation.status === "active" && automation.nextRunAt === null) {
      const over =
        outcome.status === "succeeded"
          ? "Its last run is over."
          : `Its last run failed: ${outcome.error}`;
      const reason = automation.deferralReason ?? over;
      draft.automations[automation.id] = paused(automation, reason);
    }
    return;
  }
  // Given another time while it ran, a one-off is still to come.
  if (automation?.schedule.runAt !== run.scheduledFor) return;
  if (outcome.status === "succeeded") retire(draft, automation);
  else draft.automations[automation.id] = paused(automation, `Its run failed: ${outcome.error}`);
}

/** Take a one-off that ran off the list, and forget the oldest of those. */
function retire(draft: StoredState, automation: AutomationDefinition): void {
  delete draft.automations[automation.id];
  draft.finished[automation.id] = automation;
  const newestFirst = Object.values(draft.finished).sort((left, right) =>
    (right.lastRunAt ?? "").localeCompare(left.lastRunAt ?? ""),
  );
  for (const { id } of newestFirst.slice(maximumFinished)) {
    delete draft.finished[id];
    deleteRuns(draft, id);
  }
}

function paused(automation: AutomationDefinition, reason: string): AutomationDefinition {
  return {
    ...automation,
    status: "paused",
    nextRunAt: null,
    deferredUntil: null,
    deferralReason: storedReason(reason),
  };
}

function storedReason(reason: string | undefined): string | null {
  return reason === undefined ? null : truncate(reason, maximumReason);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function deleteRuns(draft: StoredState, automationId: string): void {
  for (const run of runsOf(draft, automationId)) delete draft.runs[run.id];
}

/** Forget a schedule's oldest runs. */
function pruneRuns(draft: StoredState, automationId: string): void {
  const newestFirst = runsOf(draft, automationId)
    .filter((run) => run.status !== "running")
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
  for (const run of newestFirst.slice(maximumRunsPerAutomation)) delete draft.runs[run.id];
}

function runsOf(draft: StoredState, automationId: string): AutomationRun[] {
  return Object.values(draft.runs).filter((run) => run.automationId === automationId);
}
