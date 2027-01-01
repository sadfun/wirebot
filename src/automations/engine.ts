/**
 * The runs of the schedules: taking those that are due and working them in the
 * chat's agent without getting in the user's way, then posting the run's
 * answer, or its failure, in the schedule's chat.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type Conversations,
  endedByShutdown,
  type RunAnswer,
  runStopped,
} from "../conversation/service.js";
import { parseSessionKey, sessionKey } from "../conversation/session.js";
import { goOnText, restartLimit, type Turns, type WaitingTurn } from "../conversation/turns.js";
import type { ProviderReference } from "../core/channel.js";
import { errorMessage } from "../shared/errors.js";
import { ensureDirectory } from "../shared/fs.js";
import type { Logger } from "../shared/logger.js";
import type { Atomic } from "../storage/database.js";
import type { RunMessages, RunPlace } from "./answer.js";
import { scheduledPrompt } from "./prompt.js";
import { nextRun } from "./recurrence.js";
import {
  type AutomationRunOutcome,
  type AutomationStore,
  interruptedReason,
  type RunOfSchedule,
} from "./store.js";
import type { AutomationDefinition, AutomationRun, AutomationSchedule } from "./types.js";

const pollIntervalMs = 30_000;
const maximumAtOnce = 3;
const notAllowed = "The person it runs for is not let in to its chat any more.";

export interface ScheduledRunsEngineOptions {
  readonly storage: Atomic;
  readonly store: AutomationStore;
  readonly conversations: Conversations;
  readonly turns: Turns;
  /** Whether a schedule's owner is still let in to its chat; asked until it is known. */
  readonly mayGoOn: (person: ProviderReference, target: ProviderReference) => Promise<boolean>;
  /** What a run says in its chat. */
  readonly messages: RunMessages;
  readonly workspace: string;
  readonly logger: Logger;
}

/** A run a restart cut short, and its turn, which goes on. */
interface CutShort extends RunOfSchedule {
  readonly turn: WaitingTurn;
}

export class ScheduledRunsEngine {
  readonly #storage: Atomic;
  readonly #store: AutomationStore;
  readonly #conversations: Conversations;
  readonly #turns: Turns;
  readonly #mayGoOn: ScheduledRunsEngineOptions["mayGoOn"];
  readonly #messages: RunMessages;
  readonly #workspace: string;
  readonly #logger: Logger;
  /** The runs under way or about to be, by their schedule: one at a time of each. */
  readonly #inFlight = new Map<string, Promise<void>>();
  /** How many of them work. */
  #working = 0;
  /** The runs a restart cut short, which go on before others start. */
  #cutShort: readonly CutShort[] = [];
  /** The messengers that are up: a schedule waits for the one it is in. */
  readonly #connected = new Set<string>();
  #timer: NodeJS.Timeout | undefined;
  #stopping = false;

  public constructor(options: ScheduledRunsEngineOptions) {
    this.#storage = options.storage;
    this.#store = options.store;
    this.#conversations = options.conversations;
    this.#turns = options.turns;
    this.#mayGoOn = options.mayGoOn;
    this.#messages = options.messages;
    this.#workspace = options.workspace;
    this.#logger = options.logger;
  }

  /**
   * A messenger is up: what a restart cut short of its schedules goes on, and
   * what is due starts. Of the turns that were cut short in its chats, answers
   * with those that are of no schedule's run.
   */
  public start(connector: string, turns: readonly WaitingTurn[]): readonly WaitingTurn[] {
    const underWay = this.#store
      .runsUnderWay()
      .filter(({ automation }) => automation.conversation.provider === connector);
    for (const one of underWay) {
      const turn = turns.find(({ key }) => key === one.run.id);
      try {
        if (turn === undefined) this.interrupt(one.run.id);
        else this.#cutShort = [...this.#cutShort, { ...one, turn }];
      } catch (error) {
        // What could not be kept holds up no other.
        this.#logger.error("Could not end a scheduled run that a restart cut short", error);
      }
    }
    this.#connected.add(connector);
    this.#timer ??= setInterval(() => this.startDue(), pollIntervalMs).unref();
    this.startDue();
    return turns.filter(({ key }) => !underWay.some(({ run }) => run.id === key));
  }

  /** A run that a restart cut short does not go on. */
  private interrupt(runId: string, turn?: WaitingTurn): void {
    const interrupted = this.#storage.transaction(() => {
      if (turn !== undefined) this.#turns.giveUp(turn);
      return this.#store.interruptRun(runId);
    });
    if (interrupted === undefined) return;
    this.#logger.warn("A restart interrupted a scheduled run", { runId });
    const { automation, run } = interrupted;
    // One with more runs to come does its work in the next.
    if (automation.nextRunAt !== null) return;
    void this.#messages.failure(placeOf(automation, run), interruptedReason);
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
    for (const one of this.#cutShort)
      this.setGoing(one.automation.id, async () => await this.goOn(one));
    const waiting = new Set(this.#cutShort.map(({ automation }) => automation.id));
    for (const automation of this.#store.listDueAutomations(new Date())) {
      if (!this.#connected.has(automation.conversation.provider)) continue;
      if (waiting.has(automation.id)) continue;
      this.setGoing(automation.id, async () => await this.startRun(automation));
    }
  }

  /** Take a run that is due, or let it wait for its lane. */
  private async startRun({ id, owner, deliveryTarget }: AutomationDefinition): Promise<void> {
    const isAllowed = await this.#mayGoOn(owner, deliveryTarget);
    // It may have been changed, paused or deleted meanwhile. From here to the claim nothing is awaited.
    const now = new Date();
    const automation = this.#store.getDue(id, now);
    if (automation === undefined) return;
    if (!isAllowed) {
      this.#logger.warn("Paused a schedule whose owner is not allowed any more", {
        automationId: id,
      });
      this.#store.pause(automation, notAllowed);
      return;
    }
    const lane = this.lease(automation);
    // As many work as may at once: it stays due.
    if (lane === undefined) return;
    if (!lane.acquired) {
      this.#store.deferDue(automation, lane.retryAt, lane.reason);
      return;
    }
    try {
      const run: AutomationRun = {
        id: crypto.randomUUID(),
        automationId: id,
        scheduledFor: automation.nextRunAt,
        status: "running",
        startedAt: now.toISOString(),
        finishedAt: null,
        threadId: null,
        error: null,
      };
      const claim = { run, ...following(automation.schedule, now) };
      await this.work(this.#store.claimRun(automation, claim), run, lane.signal);
    } finally {
      lane.release();
    }
  }

  /** Set a schedule's run going, unless one is. */
  private setGoing(id: string, work: () => Promise<void>): void {
    if (this.#stopping || this.#inFlight.has(id)) return;
    const going = work()
      .catch((error: unknown) => {
        this.#logger.error("Could not start a scheduled run that is due", error);
      })
      .finally(() => this.#inFlight.delete(id));
    this.#inFlight.set(id, going);
  }

  /** Go on with a run a restart cut short, in its session, or let it wait for its lane. */
  private async goOn(one: CutShort): Promise<void> {
    const { automation, run, turn } = one;
    const isAllowed = await this.#mayGoOn(turn.owner, turn.target);
    if (!isAllowed || turn.restarts >= restartLimit) {
      this.interrupt(run.id, turn);
      this.#cutShort = this.#cutShort.filter((other) => other !== one);
      return;
    }
    // What a task it handed over found waits for the same lane.
    const lane = this.lease(automation, turn.run && sessionKey(turn.run));
    if (lane?.acquired !== true) return;
    this.#cutShort = this.#cutShort.filter((other) => other !== one);
    try {
      await this.work(automation, run, lane.signal, turn);
    } finally {
      lane.release();
    }
  }

  /**
   * A heartbeat continues one of the chat's sessions, so it starts once the
   * chat is quiet; a cron run has a session and a lane of its own. Undefined
   * while as many work as may at once.
   */
  private lease(
    automation: AutomationDefinition,
    ownLane = `schedule:${automation.id}`,
  ): ReturnType<Conversations["tryAcquireBackground"]> | undefined {
    if (this.#working >= maximumAtOnce) return undefined;
    const lease = this.#conversations.tryAcquireBackground(
      automation.conversation.id,
      automation.threadId === null ? ownLane : undefined,
    );
    if (!lease.acquired) return lease;
    this.#working += 1;
    return {
      ...lease,
      release: () => {
        this.#working -= 1;
        lease.release();
      },
    };
  }

  /**
   * A run from its claim to its record. It never fails: its failure is the
   * record's. One that a shutdown cuts short stays under way on record, as
   * after a crash, for the next start to go on with (`turn`) or to start anew.
   */
  private async work(
    automation: AutomationDefinition,
    run: AutomationRun,
    signal: AbortSignal,
    turn?: WaitingTurn,
  ): Promise<void> {
    const place = placeOf(automation, run);
    try {
      // Stopped by a person while it waited to go on.
      if (turn !== undefined && !this.#turns.take(turn)) throw runStopped();
      const answer = await this.runAgent(automation, run, signal, turn);
      // An answer that could not be posted is a run that failed: nobody heard of it.
      const kept = await this.#messages.answer(place, answer, signal);
      this.record(run, { status: "succeeded" }, turn, kept);
    } catch (error) {
      if (endedByShutdown(signal)) return;
      const reason = await this.#messages.failed(place, error, signal);
      this.record(run, { status: "failed", error: reason }, turn);
    }
  }

  /** Its turn ends with it, also one (`turn`) that did not get to go on. */
  private record(
    run: AutomationRun,
    outcome: AutomationRunOutcome,
    turn?: WaitingTurn,
    kept?: () => void,
  ): void {
    try {
      this.#storage.transaction(() => {
        kept?.();
        if (turn !== undefined) this.#turns.giveUp(turn);
        this.#turns.end(run.id);
        this.#store.completeRun(run.id, outcome);
      });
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
    turn: WaitingTurn | undefined,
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
      goesOn: turn,
      signal,
      started: (session) => this.#store.recordRunSession(run.id, sessionKey(session)),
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
