/** The schedules and their runs. */
import { errorMessage } from "../shared/errors.js";
import { truncate } from "../shared/text.js";
import type { Database } from "../storage/database.js";
import { nextRun } from "./recurrence.js";
import type { AutomationDefinition, AutomationRun, AutomationSchedule } from "./types.js";

/** How many ended runs are kept of a schedule, the latest: one may run every minute. */
const keptRuns = 100;
/** The longest reason and the longest error that are kept. */
const maximumReason = 1_000;
const maximumError = 20_000;

/** A schedule whose run is to start. */
export type DueAutomation = AutomationDefinition & { readonly nextRunAt: string };

/** A run and the schedule it is of, which may be a one-off that is over. */
export interface RunOfSchedule {
  readonly run: AutomationRun;
  readonly automation: AutomationDefinition;
}

export class AutomationStore {
  readonly #database: Database;
  /** The schedules whose run is being worked, by their ids: also one whose session still opens, which is not on record yet. */
  public readonly atWork = new Set<string>();

  public constructor(database: Database) {
    this.#database = database;
    // Up to 0.7.0-beta6 a run was on record before it had begun. One that had not is due again.
    const unbegun = this.runs("status = 'running' and run ->> 'threadId' is null");
    for (const { run, automation } of unbegun) {
      if (!isAsClaimed(automation, run)) continue;
      database.transaction(() => {
        database.run("delete from runs where id = $id", { id: run.id });
        this.keep({ ...automation, nextRunAt: run.scheduledFor });
      });
    }
    // Nor was the model and effort of one under way with its turn.
    database.run(
      `update turns set turn = json_set(turn, '$.run.options', json_patch('{}', json_object(
         'model', schedules.schedule ->> 'model',
         'thought_level', schedules.schedule ->> 'reasoningEffort'
       )))
       from runs join schedules on schedules.id = runs.schedule
       where runs.id = turn ->> '$.run.id' and turn -> '$.run.options' is null`,
    );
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

  /** The schedules whose run is to start, the longest due first. One that still runs waits for that. */
  public listDue(at: Date): readonly DueAutomation[] {
    return this.listAutomations()
      .filter((automation) => isDue(automation, at))
      .filter(({ id }) => !this.isRunning(id))
      .toSorted((left, right) => left.nextRunAt.localeCompare(right.nextRunAt));
  }

  /** Whether a run of the schedule is under way. */
  public isRunning(id: string): boolean {
    if (this.atWork.has(id)) return true;
    const running = "select 1 from runs where schedule = $id and status = 'running'";
    return this.#database.get(running, { id }) !== undefined;
  }

  public keep(automation: AutomationDefinition): void {
    this.#database.run(
      `insert into schedules values ($id, $schedule, 0)
       on conflict do update set schedule = $schedule, is_over = 0`,
      { id: automation.id, schedule: JSON.stringify(automation) },
    );
  }

  /** Removes the automation along with all of its runs. */
  public deleteAutomation(id: string): boolean {
    return this.#database.run("delete from schedules where id = $id and not is_over", { id });
  }

  /**
   * Take a due run as it begins, by its schedule as it was read for it: it is on
   * record and its schedule moves on, in one step. False when the schedule was
   * changed, paused or deleted since: while it is due, a run is to come that does
   * what it says by then.
   */
  public claimRun(run: AutomationRun, { nextRunAt, revision }: DueAutomation): boolean {
    const automation = this.getAutomation(run.automationId);
    if (automation?.nextRunAt !== nextRunAt || automation.revision !== revision) return false;
    this.#database.transaction(() => {
      this.keep({
        ...automation,
        ...following(automation.schedule, new Date(run.startedAt)),
        lastRunAt: run.startedAt,
      });
      this.keepRun(run);
      this.#database.run(
        `delete from runs where id in (
           select id from runs where schedule = $id and status <> 'running'
           order by run ->> 'startedAt' desc limit -1 offset ${keptRuns}
         )`,
        { id: automation.id },
      );
    });
    return true;
  }

  /** Stop a schedule whose run may not start. */
  public pause(automation: AutomationDefinition, reason: string): void {
    this.keep({
      ...automation,
      status: "paused",
      nextRunAt: null,
      deferralReason: truncate(reason, maximumReason),
    });
  }

  public findRun(id: string): RunOfSchedule | undefined {
    return this.runs("runs.id = $id", { id })[0];
  }

  /**
   * Record how a run under way ended, by itself or with an `error`, and with it
   * what becomes of a schedule that has no other to come.
   */
  public completeRun(id: string, error?: string): void {
    const found = this.findRun(id);
    if (found?.run.status !== "running") return;
    const { run, automation } = found;
    const isFailed = error !== undefined;
    this.#database.transaction(() => {
      this.keepRun({
        ...run,
        status: isFailed ? "failed" : "succeeded",
        finishedAt: new Date().toISOString(),
        error: isFailed ? truncate(error, maximumError) : null,
      });
      if (automation.schedule.type === "recurring") {
        if (automation.status !== "active" || automation.nextRunAt !== null) return;
        const over = isFailed ? `Its last run failed: ${error}` : "Its last run is over.";
        this.pause(automation, automation.deferralReason ?? over);
        return;
      }
      // Given another time while it ran, a one-off is still to come.
      if (automation.schedule.runAt !== run.scheduledFor) return;
      if (isFailed) this.pause(automation, `Its run failed: ${error}`);
      else
        this.#database.run("update schedules set is_over = 1 where id = $id", {
          id: automation.id,
        });
    });
  }

  /** The runs that were under way as Wirebot stopped and have no turn to go on with. */
  public runsWithoutTurn(): readonly RunOfSchedule[] {
    return this.runs("status = 'running' and runs.id not in (select key from turns)");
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

  private keepRun(run: AutomationRun): void {
    this.#database.run(
      "insert into runs (id, run) values ($id, $run) on conflict do update set run = $run",
      { id: run.id, run: JSON.stringify(run) },
    );
  }
}

export function isDue(automation: AutomationDefinition, at: Date): automation is DueAutomation {
  const { status, nextRunAt } = automation;
  return status === "active" && nextRunAt !== null && Date.parse(nextRunAt) <= at.getTime();
}

/** Whether a schedule has the times that a run's claim left it with: nobody changed it since, or it has none. */
function isAsClaimed(automation: AutomationDefinition, run: AutomationRun): boolean {
  if (automation.status !== "active") return false;
  return automation.nextRunAt === null || automation.updatedAt <= run.startedAt;
}

/**
 * The run after the one that starts now. Counted from now, so the runs that
 * were missed meanwhile are one run. A rule that fails here does not take the
 * run that is due with it: the schedule pauses after it, with the reason.
 */
function following(
  schedule: AutomationSchedule,
  now: Date,
): Pick<AutomationDefinition, "nextRunAt" | "deferralReason"> {
  try {
    return { nextRunAt: nextRun(schedule, now)?.toISOString() ?? null, deferralReason: null };
  } catch (error) {
    const reason = `Its next run could not be worked out: ${errorMessage(error)}`;
    return { nextRunAt: null, deferralReason: truncate(reason, maximumReason) };
  }
}
