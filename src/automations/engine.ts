/**
 * The runs of the schedules: taking those that are due and working them in the
 * chat's agent without getting in the user's way, then posting the run's
 * answer, or its failure, in the schedule's chat.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type BackgroundLease,
  type Conversations,
  endedByShutdown,
  type RunAnswer,
  runStopped,
} from "../conversation/service.js";
import { parseSessionKey, sessionKey } from "../conversation/session.js";
import { goOnText, type Turn, type Turns } from "../conversation/turns.js";
import type { MessagingChannel } from "../core/channel.js";
import { errorMessage } from "../shared/errors.js";
import { ensureDirectory } from "../shared/fs.js";
import type { Logger } from "../shared/logger.js";
import type { RunMessages, RunPlace } from "./answer.js";
import { scheduledPrompt } from "./prompt.js";
import { nextRun } from "./recurrence.js";
import { isAllowed } from "./schedules.js";
import {
  type AutomationRunOutcome,
  type AutomationStore,
  interruptedReason,
  type RunOfSchedule,
} from "./store.js";
import type { AutomationDefinition, AutomationRun, AutomationSchedule } from "./types.js";

const pollIntervalMs = 30_000;
/** How long a run waits that could not start for a reason of no known length. */
const deferralMs = 30_000;
const maximumAtOnce = 3;

export interface ScheduledRunsEngineOptions {
  readonly store: AutomationStore;
  readonly conversations: Conversations;
  readonly turns: Turns;
  /** The messengers: whether a schedule's owner may still use Wirebot. */
  readonly channels: readonly MessagingChannel[];
  /** What a run says in its chat. */
  readonly messages: RunMessages;
  readonly workspace: string;
  readonly logger: Logger;
}

/** The lane a run holds (the chat's for a heartbeat, its own for a cron run); a stop of the chat aborts the signal. */
interface Lane {
  readonly release: () => void;
  readonly signal: AbortSignal;
}

/** A run a restart cut short, and its turn, which goes on. */
interface CutShort extends RunOfSchedule {
  readonly turn: Turn;
}

export class ScheduledRunsEngine {
  readonly #store: AutomationStore;
  readonly #conversations: Conversations;
  readonly #turns: Turns;
  readonly #channels: readonly MessagingChannel[];
  readonly #messages: RunMessages;
  readonly #workspace: string;
  readonly #logger: Logger;
  /** The runs under way, by their schedule: one at a time of each. */
  readonly #inFlight = new Map<string, Promise<void>>();
  /** The runs a restart cut short, which go on before others start. */
  #cutShort: readonly CutShort[] = [];
  #timer: NodeJS.Timeout | undefined;
  #tick: Promise<void> | undefined;
  #stopping = false;

  public constructor(options: ScheduledRunsEngineOptions) {
    this.#store = options.store;
    this.#conversations = options.conversations;
    this.#turns = options.turns;
    this.#channels = options.channels;
    this.#messages = options.messages;
    this.#workspace = options.workspace;
    this.#logger = options.logger;
  }

  public async start(): Promise<void> {
    this.#cutShort = this.#store.runsUnderWay().flatMap((one) => {
      const turn = this.#turns.take(one.run.id);
      return turn === undefined ? [] : [{ ...one, turn }];
    });
    const goOn = new Set(this.#cutShort.map(({ run }) => run.id));
    const interrupted = await this.#store.recoverInterruptedRuns(goOn);
    if (interrupted.length > 0) {
      this.#logger.warn("Recovered interrupted scheduled runs", { count: interrupted.length });
    }
    for (const { automation, run } of interrupted) {
      // One with more runs to come does its work in the next.
      if (automation.nextRunAt !== null) continue;
      void this.#messages.failure(placeOf(automation, run), interruptedReason);
    }
    this.#timer = setInterval(() => void this.tick(), pollIntervalMs);
    this.#timer.unref();
    await this.tick();
  }

  public async stop(): Promise<void> {
    this.#stopping = true;
    clearInterval(this.#timer);
    await this.#conversations.interruptScheduled();
    await this.#tick;
    await Promise.all(this.#inFlight.values());
  }

  /** Start what is due. Its runs go on by themselves. */
  public async tick(): Promise<void> {
    this.#tick ??= this.startDue()
      .catch((error: unknown) => {
        this.#logger.error("Could not start the scheduled runs that are due", error);
      })
      .finally(() => {
        this.#tick = undefined;
      });
    await this.#tick;
  }

  private async startDue(): Promise<void> {
    for (const one of this.#cutShort) {
      if (this.#stopping || this.#inFlight.size >= maximumAtOnce) return;
      await this.goOn(one);
    }
    for (const automation of this.#store.listDueAutomations(new Date())) {
      if (this.#stopping || this.#inFlight.size >= maximumAtOnce) return;
      if (!this.#inFlight.has(automation.id)) await this.startRun(automation);
    }
  }

  /** Take a run that is due and set it going, or let it wait for its lane. */
  private async startRun(automation: AutomationDefinition): Promise<void> {
    const { nextRunAt } = automation;
    if (nextRunAt === null || !(await this.mayRun(automation, nextRunAt))) return;
    const lane = await this.acquireLane(automation, nextRunAt);
    if (lane === undefined) return;

    const run: AutomationRun = {
      id: crypto.randomUUID(),
      automationId: automation.id,
      scheduledFor: nextRunAt,
      status: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      threadId: null,
      error: null,
    };
    this.setGoing(automation, this.work(automation, run, lane));
  }

  private setGoing({ id }: AutomationDefinition, work: Promise<void>): void {
    this.#inFlight.set(
      id,
      work.finally(() => this.#inFlight.delete(id)),
    );
  }

  /** Go on with a run a restart cut short, in its session, or let it wait for its lane. */
  private async goOn({ automation, run, turn }: CutShort): Promise<void> {
    // What a task it handed over found waits for the same lane.
    const lane = this.lease(automation, turn.run && sessionKey(turn.run));
    if (!lane.acquired) return;
    this.#cutShort = this.#cutShort.filter((one) => one.run.id !== run.id);
    this.setGoing(automation, this.work(automation, run, lane, turn));
  }

  /** A schedule acts for its owner, so it stops when they may no longer use Wirebot. */
  private async mayRun(automation: AutomationDefinition, due: string): Promise<boolean> {
    let allowed: boolean;
    try {
      allowed = await isAllowed(this.#channels, automation.owner);
    } catch (error) {
      this.#logger.warn("Could not check who owns a schedule", {
        automationId: automation.id,
        error: errorMessage(error),
      });
      const reason = "Could not check that its owner may still use Wirebot.";
      await this.#store.deferDue(automation.id, due, soon(), reason);
      return false;
    }
    if (allowed) return true;

    this.#logger.warn("Paused a schedule whose owner is not allowed any more", {
      automationId: automation.id,
    });
    const reason = "The messaging provider no longer authorizes this schedule's owner.";
    await this.#store.pauseDue(automation.id, due, reason);
    return false;
  }

  /**
   * A heartbeat continues one of the chat's sessions, so it starts once the
   * chat is quiet; a cron run has a session and a lane of its own.
   */
  private lease(
    automation: AutomationDefinition,
    ownLane = `schedule:${automation.id}`,
  ): BackgroundLease {
    return this.#conversations.tryAcquireBackground(
      automation.conversation.id,
      automation.threadId === null ? ownLane : undefined,
    );
  }

  private async acquireLane(
    automation: AutomationDefinition,
    due: string,
  ): Promise<Lane | undefined> {
    const lease = this.lease(automation);
    if (lease.acquired) return lease;
    await this.#store.deferDue(automation.id, due, lease.retryAt, lease.reason);
    return undefined;
  }

  /**
   * A run from its claim to its record. It never fails: its failure is the
   * record's. One that a shutdown cuts short stays under way on record, as
   * after a crash, for the next start to go on with (`turn`) or to start anew.
   */
  private async work(
    automation: AutomationDefinition,
    run: AutomationRun,
    lane: Lane,
    turn?: Turn,
  ): Promise<void> {
    try {
      const next = following(automation.schedule, new Date(run.startedAt));
      const claimed =
        turn === undefined ? await this.#store.claimRun({ run, ...next }) : automation;
      // Changed, paused or deleted since it was found due.
      if (claimed === undefined) return;
      // Stopped by a person while it waited to go on.
      if (turn !== undefined && !this.#turns.has(run.id)) throw runStopped();
      const answer = await this.runAgent(claimed, run, lane.signal, turn);
      // An answer that could not be posted is a run that failed: nobody heard of it.
      await this.#messages.answer(placeOf(claimed, run), answer, lane.signal);
      await this.record(run, { status: "succeeded" });
    } catch (error) {
      if (endedByShutdown(lane.signal)) return;
      // A claim that did not reach the disk ends here too: the store holds it all the same.
      const reason = await this.#messages.failed(placeOf(automation, run), error, lane.signal);
      await this.record(run, { status: "failed", error: reason });
    } finally {
      lane.release();
    }
  }

  private async record(run: AutomationRun, outcome: AutomationRunOutcome): Promise<void> {
    try {
      await this.#turns.end(run.id);
      await this.#store.completeRun(run.id, outcome);
    } catch (error) {
      this.#logger.error("Could not record how a scheduled run ended", error, {
        automationId: run.automationId,
        runId: run.id,
      });
    }
  }

  /** Give the schedule's prompt to the chat's agent, or have it go on, and wait until it is done. */
  private async runAgent(
    automation: AutomationDefinition,
    run: AutomationRun,
    signal: AbortSignal,
    turn: Turn | undefined,
  ): Promise<RunAnswer> {
    const memoryPath = await this.ensureMemoryFile(automation.id);
    const { threadId } = automation;
    return await this.#conversations.runScheduled({
      conversationKey: automation.conversation.id,
      connector: automation.conversation.provider,
      prompt:
        turn === undefined
          ? scheduledPrompt(automation, run, memoryPath, new Date())
          : goOnText(turn),
      title: `Scheduled: ${automation.name}`,
      session: turn?.run ?? (threadId === null ? undefined : parseSessionKey(threadId)),
      invocation: {
        owner: automation.owner,
        deliveryTarget: automation.deliveryTarget,
        run: { id: run.id, name: automation.name, apart: automation.threadId === null },
      },
      model: automation.model ?? undefined,
      effort: automation.reasoningEffort ?? undefined,
      signal,
      started: async (session) => await this.#store.recordRunSession(run.id, sessionKey(session)),
    });
  }

  /** What the runs of a schedule tell each other, in a file they read and write themselves. */
  private async ensureMemoryFile(automationId: string): Promise<string> {
    const directory = join(this.#workspace, ".wirebot", "automations", automationId);
    const path = join(directory, "memory.md");
    await ensureDirectory(directory);
    try {
      await writeFile(path, "# Automation memory\n\n", {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    return path;
  }
}

function placeOf(automation: AutomationDefinition, run: AutomationRun): RunPlace {
  return {
    runId: run.id,
    name: automation.name,
    target: automation.deliveryTarget,
    chat: automation.conversation.id,
  };
}

/**
 * The run after the one that starts now. Counted from now, so the runs that
 * were missed meanwhile are one run. A rule that fails here does not take the
 * run that is due with it: the schedule pauses after it, with the reason.
 */
function following(
  schedule: AutomationSchedule,
  now: Date,
): Readonly<{ nextRunAt: string | null; reason?: string }> {
  try {
    return { nextRunAt: nextRun(schedule, now)?.toISOString() ?? null };
  } catch (error) {
    return {
      nextRunAt: null,
      reason: `Its next run could not be worked out: ${errorMessage(error)}`,
    };
  }
}

function soon(): Date {
  return new Date(Date.now() + deferralMs);
}
