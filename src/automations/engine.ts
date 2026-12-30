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
  /** The messengers that are up: a schedule waits for the one it is in. */
  readonly #connected = new Set<string>();
  #timer: NodeJS.Timeout | undefined;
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

  /** A messenger is up: what a restart cut short of its schedules goes on, and what is due starts. */
  public async start(connector: string): Promise<void> {
    const left: RunOfSchedule[] = [];
    for (const one of this.#store.runsUnderWay()) {
      if (one.automation.conversation.provider !== connector) continue;
      const turn = this.#turns.take(one.run.id);
      if (turn === undefined) left.push(one);
      else this.#cutShort = [...this.#cutShort, { ...one, turn }];
    }
    try {
      await this.endInterrupted(left);
    } finally {
      this.#connected.add(connector);
      this.#timer ??= setInterval(() => this.startDue(), pollIntervalMs).unref();
      this.startDue();
    }
  }

  private async endInterrupted(left: readonly RunOfSchedule[]): Promise<void> {
    const interrupted = await this.#store.recoverInterruptedRuns(left);
    if (interrupted.length > 0) {
      this.#logger.warn("Recovered interrupted scheduled runs", { count: interrupted.length });
    }
    for (const { automation, run } of interrupted) {
      // One with more runs to come does its work in the next.
      if (automation.nextRunAt !== null) continue;
      void this.#messages.failure(placeOf(automation, run), interruptedReason);
    }
  }

  public async stop(): Promise<void> {
    this.#stopping = true;
    clearInterval(this.#timer);
    await this.#conversations.interruptScheduled();
    await Promise.all(this.#inFlight.values());
  }

  /**
   * Start what is due, without waiting for any of it: a messenger that is slow
   * to say who a schedule's owner is holds up that one alone.
   */
  private startDue(): void {
    for (const one of this.#cutShort) {
      if (this.#stopping || this.#inFlight.size >= maximumAtOnce) return;
      this.goOn(one);
    }
    const waiting = new Set(this.#cutShort.map(({ automation }) => automation.id));
    for (const automation of this.#store.listDueAutomations(new Date())) {
      if (this.#stopping || this.#inFlight.size >= maximumAtOnce) return;
      const { id, conversation } = automation;
      if (!this.#connected.has(conversation.provider)) continue;
      if (!waiting.has(id) && !this.#inFlight.has(id)) this.setGoing(id, this.startRun(automation));
    }
  }

  /** Take a run that is due, or let it wait for its lane. */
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
    await this.work(automation, run, lane);
  }

  private setGoing(id: string, work: Promise<void>): void {
    const going = work
      .catch((error: unknown) => {
        this.#logger.error("Could not start a scheduled run that is due", error);
      })
      .finally(() => this.#inFlight.delete(id));
    this.#inFlight.set(id, going);
  }

  /** Go on with a run a restart cut short, in its session, or let it wait for its lane. */
  private goOn({ automation, run, turn }: CutShort): void {
    // What a task it handed over found waits for the same lane.
    const lane = this.lease(automation, turn.run && sessionKey(turn.run));
    if (!lane.acquired) return;
    this.#cutShort = this.#cutShort.filter((one) => one.run.id !== run.id);
    this.setGoing(automation.id, this.work(automation, run, lane, turn));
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

  /** For people to continue the run in: its turn has the session too, so the run goes on without this. */
  private async recordSession(run: AutomationRun, session: string): Promise<void> {
    await this.#store.recordRunSession(run.id, session).catch((error: unknown) => {
      this.#logger.error("Could not record a scheduled run's session", error, { runId: run.id });
    });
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
      started: async (session) => await this.recordSession(run, sessionKey(session)),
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
