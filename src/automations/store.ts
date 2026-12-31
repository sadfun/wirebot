/** The schedules and their runs. */
import { truncate } from "../shared/text.js";
import type { Database } from "../storage/database.js";
import {
  type AutomationDefinition,
  type AutomationRun,
  automationDefinitionSchema,
  maximumError,
  maximumReason,
} from "./types.js";

/** How many ended runs are kept of a schedule, the latest: one may run every minute. */
const keptRuns = 100;

/** The start of a run: the schedule moves on to its next, or to none. */
export interface AutomationRunClaim {
  readonly run: AutomationRun;
  readonly nextRunAt: string | null;
  /** Why there is no next one, where it is not that the rule has ended. */
  readonly reason?: string | undefined;
}

/** A schedule whose run is to start. */
export type DueAutomation = AutomationDefinition & { readonly nextRunAt: string };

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

export class AutomationStore {
  readonly #database: Database;

  public constructor(database: Database) {
    this.#database = database;
  }

  public getAutomation(id: string): AutomationDefinition | undefined {
    return this.#database.documents<AutomationDefinition>(
      "select schedule from schedules where id = $id and not is_over",
      { id },
    )[0];
  }

  public listAutomations(): readonly AutomationDefinition[] {
    return this.#database.documents(
      "select schedule from schedules where not is_over order by schedule ->> 'createdAt'",
    );
  }

  public listDueAutomations(at: Date): readonly DueAutomation[] {
    return this.listAutomations()
      .filter((automation) => isDue(automation, at))
      .toSorted((left, right) => left.nextRunAt.localeCompare(right.nextRunAt));
  }

  /** The schedule as it is now, if its run is due. */
  public getDue(id: string, at: Date): DueAutomation | undefined {
    const automation = this.getAutomation(id);
    return automation !== undefined && isDue(automation, at) ? automation : undefined;
  }

  /** Whether a run of the schedule is under way. */
  public isRunning(id: string): boolean {
    const running = "select 1 from runs where schedule = $id and status = 'running'";
    return this.#database.get(running, { id }) !== undefined;
  }

  public putAutomation(automation: AutomationDefinition): void {
    this.keep(automationDefinitionSchema.parse(automation));
  }

  public updateAutomation(
    id: string,
    update: (current: AutomationDefinition) => AutomationDefinition,
  ): AutomationDefinition | undefined {
    const current = this.getAutomation(id);
    if (current === undefined) return undefined;
    const updated = automationDefinitionSchema.parse(update(current));
    this.keep(updated);
    return updated;
  }

  /** Removes the automation along with all of its runs. */
  public deleteAutomation(id: string): boolean {
    return this.#database.run("delete from schedules where id = $id and not is_over", { id });
  }

  /** Take a due run: it is on record and its schedule moves on, in one step. Answers with the schedule as it is then. */
  public claimRun(
    automation: AutomationDefinition,
    { run, nextRunAt, reason }: AutomationRunClaim,
  ): AutomationDefinition {
    const claimed: AutomationDefinition = {
      ...automation,
      nextRunAt,
      lastRunAt: run.startedAt,
      deferredUntil: null,
      deferralReason: storedReason(reason),
    };
    this.#database.transaction(() => {
      this.keep(claimed);
      this.keepRun(run);
      this.#database.run(
        `delete from runs where id in (
           select id from runs where schedule = $id and status <> 'running'
           order by run ->> 'startedAt' desc limit -1 offset ${keptRuns}
         )`,
        { id: automation.id },
      );
    });
    return claimed;
  }

  /** Let a due run wait. */
  public deferDue(automation: DueAutomation, until: Date, reason: string): void {
    this.keep({
      ...automation,
      deferredUntil: until.toISOString(),
      deferralReason: storedReason(reason),
    });
  }

  /** Stop a schedule whose run may not start. */
  public pause(automation: AutomationDefinition, reason: string): void {
    this.keep({
      ...automation,
      status: "paused",
      nextRunAt: null,
      deferredUntil: null,
      deferralReason: storedReason(reason),
    });
  }

  public findRun(id: string): RunOfSchedule | undefined {
    return this.runs("runs.id = $id", { id })[0];
  }

  /** Keep the session a run works in, once it has one. */
  public recordRunSession(id: string, threadId: string): void {
    const run = this.findRun(id)?.run;
    if (run?.status === "running") this.keepRun({ ...run, threadId });
  }

  /** Record how a run ended, and with it what becomes of a schedule that has no other to come. */
  public completeRun(id: string, outcome: AutomationRunOutcome): void {
    const run = this.findRun(id)?.run;
    if (run?.status !== "running") return;
    this.#database.transaction(() => {
      this.keepRun({
        ...run,
        status: outcome.status,
        finishedAt: new Date().toISOString(),
        error: outcome.status === "succeeded" ? null : truncate(outcome.error, maximumError),
      });
      const automation = this.getAutomation(run.automationId);
      if (automation === undefined) return;
      if (automation.schedule.type === "recurring") {
        if (automation.status !== "active" || automation.nextRunAt !== null) return;
        const over =
          outcome.status === "succeeded"
            ? "Its last run is over."
            : `Its last run failed: ${outcome.error}`;
        this.pause(automation, automation.deferralReason ?? over);
        return;
      }
      // Given another time while it ran, a one-off is still to come.
      if (automation.schedule.runAt !== run.scheduledFor) return;
      if (outcome.status !== "succeeded")
        this.pause(automation, `Its run failed: ${outcome.error}`);
      else
        this.#database.run("update schedules set is_over = 1 where id = $id", {
          id: automation.id,
        });
    });
  }

  /** The runs that Wirebot left under way as it stopped, with their schedules. */
  public runsUnderWay(): readonly RunOfSchedule[] {
    return this.runs("status = 'running' and not is_over order by run ->> 'startedAt'");
  }

  /**
   * End a run that does not go on after a restart, and return it. Undefined for
   * one without a session, which had not begun: it is due again.
   */
  public interruptRun(id: string): RunOfSchedule | undefined {
    const found = this.findRun(id);
    if (found === undefined) return undefined;
    const { run, automation } = found;
    if (run.threadId === null && isAsClaimed(automation, run)) {
      this.#database.transaction(() => {
        this.#database.run("delete from runs where id = $id", { id });
        this.keep({ ...automation, nextRunAt: run.scheduledFor });
      });
      return undefined;
    }
    this.completeRun(id, { status: "interrupted", error: interruptedReason });
    return found;
  }

  private runs(condition: string, values: Readonly<Record<string, string>> = {}): RunOfSchedule[] {
    return this.#database
      .all<{ readonly run: string; readonly automation: string }>(
        `select run, schedules.schedule as automation
         from runs join schedules on schedules.id = runs.schedule where ${condition}`,
        values,
      )
      .map(({ run, automation }) => ({ run: JSON.parse(run), automation: JSON.parse(automation) }));
  }

  private keep(automation: AutomationDefinition): void {
    this.#database.run(
      `insert into schedules values ($id, $schedule, 0)
       on conflict do update set schedule = $schedule, is_over = 0`,
      { id: automation.id, schedule: JSON.stringify(automation) },
    );
  }

  private keepRun(run: AutomationRun): void {
    this.#database.run(
      "insert into runs (id, run) values ($id, $run) on conflict do update set run = $run",
      { id: run.id, run: JSON.stringify(run) },
    );
  }
}

function isDue(automation: AutomationDefinition, at: Date): automation is DueAutomation {
  const { status, nextRunAt, deferredUntil } = automation;
  const isPast = (instant: string): boolean => Date.parse(instant) <= at.getTime();
  if (status !== "active" || nextRunAt === null || !isPast(nextRunAt)) return false;
  return deferredUntil === null || isPast(deferredUntil);
}

/** Whether a schedule has the times that a run's claim left it with: nobody changed it since, or it has none. */
function isAsClaimed(automation: AutomationDefinition, run: AutomationRun): boolean {
  if (automation.status !== "active") return false;
  return automation.nextRunAt === null || automation.updatedAt <= run.startedAt;
}

function storedReason(reason: string | undefined): string | null {
  return reason === undefined ? null : truncate(reason, maximumReason);
}
