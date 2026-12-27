/**
 * The runs of the schedules: taking those that are due and working them in the
 * chat's agent without getting in the user's way, then posting the run's
 * answer, or its failure, in the schedule's chat.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Conversations, RunAnswer } from "../conversation/service.js";
import { parseSessionKey, sessionKey } from "../conversation/session.js";
import type { Transcripts } from "../conversation/transcript.js";
import type {
  LostFile,
  MessagingChannel,
  OutboundMessage,
  ProviderReference,
} from "../core/channel.js";
import { errorMessage } from "../shared/errors.js";
import { ensureDirectory } from "../shared/fs.js";
import type { Logger } from "../shared/logger.js";
import { truncate } from "../shared/text.js";
import { postAnswer } from "./answer.js";
import { scheduledPrompt } from "./prompt.js";
import { nextRun } from "./recurrence.js";
import { isAllowed } from "./schedules.js";
import { type AutomationRunOutcome, type AutomationStore, interruptedReason } from "./store.js";
import type { AutomationDefinition, AutomationRun, AutomationSchedule } from "./types.js";

const pollIntervalMs = 30_000;
/** How long a run waits that could not start for a reason of no known length. */
const deferralMs = 30_000;
const maximumAtOnce = 3;
/** How much of a failed run's error its chat is told. */
const failureLength = 4_000;

export interface ScheduledRunsEngineOptions {
  readonly store: AutomationStore;
  readonly conversations: Conversations;
  /** The messengers: whether a schedule's owner may still use Wirebot, and where a run's answer is posted. */
  readonly channels: readonly MessagingChannel[];
  /** The chats' records, which keep a run's answer as posted. */
  readonly transcripts: Transcripts;
  readonly workspace: string;
  readonly outboundDirectory: string;
  readonly logger: Logger;
}

/** The lane a run holds (the chat's for a heartbeat, its own for a cron run); a stop of the chat aborts the signal. */
interface Lane {
  readonly release: () => void;
  readonly signal: AbortSignal;
}

export class ScheduledRunsEngine {
  readonly #store: AutomationStore;
  readonly #conversations: Conversations;
  readonly #channels: readonly MessagingChannel[];
  readonly #transcripts: Transcripts;
  readonly #workspace: string;
  readonly #outboundDirectory: string;
  readonly #logger: Logger;
  /** The runs under way, by their schedule: one at a time of each. */
  readonly #inFlight = new Map<string, Promise<void>>();
  #timer: NodeJS.Timeout | undefined;
  #tick: Promise<void> | undefined;
  #stopping = false;

  public constructor(options: ScheduledRunsEngineOptions) {
    this.#store = options.store;
    this.#conversations = options.conversations;
    this.#channels = options.channels;
    this.#transcripts = options.transcripts;
    this.#workspace = options.workspace;
    this.#outboundDirectory = options.outboundDirectory;
    this.#logger = options.logger;
  }

  public async start(): Promise<void> {
    const interrupted = await this.#store.recoverInterruptedRuns();
    if (interrupted.length > 0) {
      this.#logger.warn("Recovered interrupted scheduled runs", { count: interrupted.length });
    }
    for (const { automation, run } of interrupted) {
      // One with more runs to come does its work in the next.
      if (automation.nextRunAt !== null) continue;
      void this.reportFailure(automation, run, interruptedReason);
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
    const work = this.work(automation, run, lane).finally(() => {
      this.#inFlight.delete(automation.id);
    });
    this.#inFlight.set(automation.id, work);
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
  private async acquireLane(
    automation: AutomationDefinition,
    due: string,
  ): Promise<Lane | undefined> {
    const lease = this.#conversations.tryAcquireBackground(
      automation.conversation.id,
      automation.threadId === null ? `schedule:${automation.id}` : undefined,
    );
    if (lease.acquired) return lease;
    await this.#store.deferDue(automation.id, due, lease.retryAt, lease.reason);
    return undefined;
  }

  /**
   * A run from its claim to its record. It never fails: its failure is the
   * record's. One that a shutdown cuts short stays under way on record, as
   * after a crash, for the next start to find.
   */
  private async work(
    automation: AutomationDefinition,
    run: AutomationRun,
    lane: Lane,
  ): Promise<void> {
    try {
      const next = following(automation.schedule, new Date(run.startedAt));
      const claimed = await this.#store.claimRun({ run, ...next });
      // Changed, paused or deleted since it was found due.
      if (claimed === undefined) return;
      const answer = await this.runAgent(claimed, run, lane.signal);
      // An answer that could not be posted is a run that failed: nobody heard of it.
      await this.post(claimed, run, answer);
      await this.record(run, { status: "succeeded" });
    } catch (error) {
      if (this.#stopping) return;
      // A claim that did not reach the disk ends here too: the store holds it all the same.
      await this.record(run, await this.failed(automation, run, lane.signal, error));
    } finally {
      lane.release();
    }
  }

  /** What becomes of a run that did not get to its end, told to its chat where that is news. */
  private async failed(
    automation: AutomationDefinition,
    run: AutomationRun,
    signal: AbortSignal,
    error: unknown,
  ): Promise<AutomationRunOutcome> {
    this.#logger.error("Scheduled run failed", error, {
      automationId: automation.id,
      runId: run.id,
    });
    const reason = errorMessage(error);
    // A run the chat stopped was stopped by its people, who need not hear of it.
    if (!signal.aborted) await this.reportFailure(automation, run, reason);
    return { status: "failed", error: reason };
  }

  private async record(run: AutomationRun, outcome: AutomationRunOutcome): Promise<void> {
    try {
      await this.#store.completeRun(run.id, outcome);
    } catch (error) {
      this.#logger.error("Could not record how a scheduled run ended", error, {
        automationId: run.automationId,
        runId: run.id,
      });
    }
  }

  /** Give the schedule's prompt to the chat's agent, and wait until it is done. */
  private async runAgent(
    automation: AutomationDefinition,
    run: AutomationRun,
    signal: AbortSignal,
  ): Promise<RunAnswer> {
    const memoryPath = await this.ensureMemoryFile(automation.id);
    return await this.#conversations.runScheduled({
      conversationKey: automation.conversation.id,
      connector: automation.conversation.provider,
      prompt: scheduledPrompt(automation, run, memoryPath, new Date()),
      title: `Scheduled: ${automation.name}`,
      session: automation.threadId === null ? undefined : parseSessionKey(automation.threadId),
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

  private async post(
    automation: AutomationDefinition,
    run: AutomationRun,
    answer: RunAnswer,
  ): Promise<void> {
    const posting = {
      transcripts: this.#transcripts,
      workspace: this.#workspace,
      outboundDirectory: this.#outboundDirectory,
      publish: async (target: ProviderReference, message: OutboundMessage) =>
        await this.publish(target, message),
    };
    await postAnswer(posting, automation, run, answer);
  }

  /** Tell the schedule's chat that a run failed: the run itself may have said nothing. */
  private async reportFailure(
    automation: AutomationDefinition,
    run: AutomationRun,
    error: string,
  ): Promise<void> {
    const failure = truncate(`Scheduled run failed: ${error}`, failureLength);
    try {
      await this.publish(automation.deliveryTarget, {
        text: `⏱ ${automation.name}\n\n${failure}`,
      });
    } catch (deliveryError) {
      this.#logger.error("Could not deliver scheduled-run failure", deliveryError, {
        automationId: automation.id,
        runId: run.id,
      });
    }
  }

  private async publish(
    target: ProviderReference,
    message: OutboundMessage,
  ): Promise<readonly LostFile[]> {
    const channel = this.#channels.find((candidate) => candidate.name === target.provider);
    if (channel === undefined) throw new Error(`No messaging provider for ${target.provider}`);
    return await channel.publish(target, message);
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
