/**
 * Scheduled runs: claiming due work and running it in the chat's agent
 * without getting in the user's way. A run says what it has to itself, with
 * `send_message`; the engine posts only a failure.
 */
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Conversations } from "../conversation/service.js";
import { parseSessionKey, sessionKey } from "../conversation/session.js";
import { type MessagingChannel, type ProviderReference, sameReference } from "../core/channel.js";
import { localTimeZone } from "../shared/environment.js";
import { errorMessage } from "../shared/errors.js";
import { ensureDirectory } from "../shared/fs.js";
import type { Logger } from "../shared/logger.js";
import { truncate } from "../shared/text.js";
import {
  type AutomationOperation,
  type CreateOperation,
  miniAppCreateScheduleSchema,
  miniAppUpdateScheduleSchema,
  type UpdateOperation,
} from "./operations.js";
import { scheduledPrompt } from "./prompt.js";
import { nextOccurrence } from "./recurrence.js";
import type { AutomationStore } from "./store.js";
import { type AutomationDefinition, type AutomationRun, instantSchema } from "./types.js";

const maximumAutomationsPerConversation = 100;
/** How much of a failed run's error its chat is told. */
const failureLength = 4_000;

export type ManagedSchedule = {
  readonly id: string;
  readonly kind: "cron" | "heartbeat";
  readonly name: string;
  readonly prompt: string;
  readonly status: "active" | "paused";
  readonly rrule: string;
  readonly time_zone: string;
  /** The first run, which the rule counts from. */
  readonly start_at: string;
  readonly next_run_at: string | null;
  readonly last_run_at: string | null;
  readonly model: string | null;
  readonly reasoning_effort: string | null;
  readonly deferral_reason: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly revision: number;
};

export class AutomationManagementError extends Error {
  public override readonly name = "AutomationManagementError";
  public readonly code: "conflict" | "invalid" | "not_found";

  public constructor(code: "conflict" | "invalid" | "not_found", message: string) {
    super(message);
    this.code = code;
  }
}

/** Who manages scheduled runs through the agent's tool, and from where. */
export interface ToolCaller {
  readonly owner: ProviderReference;
  readonly conversation: ProviderReference;
  readonly deliveryTarget: ProviderReference | undefined;
  /** The calling session, which a heartbeat revisits. */
  readonly session: string;
}

export interface ScheduledRunsEngineOptions {
  readonly store: AutomationStore;
  readonly conversations: Conversations;
  /** The messengers: whether a schedule's owner may still use Wirebot, and where a failure is posted. */
  readonly channels: readonly MessagingChannel[];
  readonly workspace: string;
  readonly logger: Logger;
  /** Test seams; production relies on the defaults. */
  readonly pollIntervalMs?: number;
  readonly deferralMs?: number;
  readonly maxConcurrency?: number;
  readonly now?: () => Date;
  readonly createId?: () => string;
}

/** The lane a run holds (the chat's for a heartbeat, its own for a cron run); a stop of the chat aborts the signal. */
interface Lane {
  readonly release: () => void;
  readonly signal: AbortSignal;
}

type LaneDecision =
  | ({ readonly acquired: true } & Lane)
  | {
      readonly acquired: false;
      readonly pause?: boolean;
      readonly reason: string;
      readonly retryAt?: Date;
    };

export class ScheduledRunsEngine {
  readonly #store: AutomationStore;
  readonly #conversations: Conversations;
  readonly #channels: ReadonlyMap<string, MessagingChannel>;
  readonly #workspace: string;
  readonly #logger: Logger;
  readonly #pollIntervalMs: number;
  readonly #deferralMs: number;
  readonly #maxConcurrency: number;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #inFlight = new Map<string, Promise<void>>();
  #timer: NodeJS.Timeout | undefined;
  #tickInProgress: Promise<void> | undefined;
  #initialized = false;
  #stopping = false;

  public constructor(options: ScheduledRunsEngineOptions) {
    this.#store = options.store;
    this.#conversations = options.conversations;
    this.#channels = new Map(options.channels.map((channel) => [channel.name, channel]));
    this.#workspace = options.workspace;
    this.#logger = options.logger;
    this.#pollIntervalMs = options.pollIntervalMs ?? 30_000;
    this.#deferralMs = options.deferralMs ?? 30_000;
    this.#maxConcurrency = options.maxConcurrency ?? 3;
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? (() => crypto.randomUUID());
  }

  public get activeCount(): number {
    return this.#inFlight.size;
  }

  public async start(): Promise<void> {
    if (this.#timer !== undefined) return;
    if (this.#stopping) throw new Error("Cannot restart a stopped scheduled-runs engine");
    await this.tick();
    this.#timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        this.#logger.error("Scheduled-runs tick failed", error);
      });
    }, this.#pollIntervalMs);
    this.#timer.unref();
  }

  /** Claims and launches due work; completion continues asynchronously. */
  public async tick(): Promise<void> {
    if (this.#stopping) return;
    await this.ensureInitialized();
    if (this.#tickInProgress !== undefined) return await this.#tickInProgress;
    const operation = this.runTick();
    this.#tickInProgress = operation;
    try {
      await operation;
    } finally {
      if (this.#tickInProgress === operation) this.#tickInProgress = undefined;
    }
  }

  public async waitForIdle(): Promise<void> {
    while (this.#inFlight.size > 0) {
      await Promise.allSettled([...this.#inFlight.values()]);
    }
  }

  public async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    const drained = (async (): Promise<void> => {
      if (this.#tickInProgress !== undefined) await this.#tickInProgress;
      await this.waitForIdle();
    })();
    await this.#conversations.interruptScheduled();
    await drained;
  }

  public listForConversation(
    owner: ProviderReference,
    conversation: ProviderReference,
  ): readonly (AutomationDefinition & { readonly kind: "cron" | "heartbeat" })[] {
    return this.#store
      .listAutomations()
      .filter(
        (automation) =>
          sameReference(automation.owner, owner) &&
          sameReference(automation.conversation, conversation),
      )
      .map((automation) => ({ ...automation, kind: automationKind(automation) }));
  }

  /** Lists every schedule owned by a user, including schedules created in other conversations. */
  public listForOwner(owner: ProviderReference): readonly ManagedSchedule[] {
    return this.#store
      .listAutomations()
      .filter((automation) => sameReference(automation.owner, owner))
      .map(summarizeAutomation);
  }

  /** Creates a fresh-task schedule from the authenticated Mini App. */
  public async createForOwner(
    owner: ProviderReference,
    conversation: ProviderReference,
    deliveryTarget: ProviderReference,
    input: unknown,
  ): Promise<Readonly<{ created: boolean; schedule: ManagedSchedule }>> {
    const { idempotency_key: idempotencyKey, ...values } = miniAppCreateScheduleSchema.parse(input);
    // The Mini App schema is derived from the operation schema, so `values` is
    // already validated; only the fixed discriminants are added here.
    const operation: CreateOperation = {
      mode: "create",
      kind: "cron",
      ...values,
    };
    const id = stableAutomationId("miniapp", owner.provider, owner.id, idempotencyKey);
    const result = await this.createAutomation(operation, {
      id,
      owner,
      conversation,
      deliveryTarget,
      threadId: null,
    });
    return { created: result.created, schedule: summarizeAutomation(result.automation) };
  }

  /** Updates an owned schedule with optimistic revision protection. */
  public async updateForOwner(
    owner: ProviderReference,
    id: string,
    input: unknown,
  ): Promise<ManagedSchedule> {
    const { expected_revision: expectedRevision, ...changes } =
      miniAppUpdateScheduleSchema.parse(input);
    // `changes` comes pre-validated through the derived Mini App schema; `id`
    // is validated by the route handler.
    const operation: UpdateOperation = { mode: "update", id, ...changes };
    const updated = await this.updateAutomation(operation, owner, undefined, expectedRevision);
    return summarizeAutomation(updated);
  }

  /** Permanently deletes an owned schedule and its retained run history. */
  public async deleteForOwner(owner: ProviderReference, id: string): Promise<void> {
    this.requireOwnedAutomation(id, owner);
    if (!(await this.#store.deleteAutomation(id))) {
      throw new AutomationManagementError("not_found", "Schedule not found");
    }
  }

  public async continueRun(
    owner: ProviderReference,
    conversation: ProviderReference,
    runId: string,
  ): Promise<Readonly<{ automationName: string; changed: boolean }>> {
    const run = this.#store.getRun(runId);
    if (run === undefined) throw new Error("Scheduled run not found");
    const automation = this.requireAccessibleAutomation(run.automationId, owner, conversation);
    if (run.threadId === null) throw new Error("The scheduled run has no session to continue.");
    const changed = await this.#conversations.activate(
      { conversationKey: conversation.id, connector: conversation.provider },
      parseSessionKey(run.threadId),
    );
    return { automationName: automation.name, changed };
  }

  private async ensureInitialized(): Promise<void> {
    if (this.#initialized) return;
    const recovered = await this.#store.recoverInterruptedRuns(this.currentDate().toISOString());
    if (recovered.length > 0) {
      this.#logger.warn("Recovered interrupted scheduled runs", { count: recovered.length });
    }
    this.#initialized = true;
  }

  private async runTick(): Promise<void> {
    const now = this.currentDate();
    let capacity = this.#maxConcurrency - this.#inFlight.size;
    if (capacity <= 0) return;

    for (const automation of this.#store.listDueAutomations(now.toISOString())) {
      if (capacity <= 0) break;
      if (this.#inFlight.has(automation.id) || automation.nextRunAt === null) continue;

      const decision = await this.acquireLane(automation, now);
      if (!decision.acquired) {
        if (decision.pause === true) {
          await this.pauseAutomation(automation, now, decision.reason, { clearNextRun: true });
          this.#logger.warn("Paused an unauthorized scheduled run", {
            automationId: automation.id,
            reason: decision.reason,
          });
        } else {
          await this.#store.deferAutomation({
            automationId: automation.id,
            expectedNextRunAt: automation.nextRunAt,
            retryAt: validRetryAt(decision.retryAt, now, this.#deferralMs).toISOString(),
            reason: decision.reason,
            updatedAt: now.toISOString(),
          });
        }
        continue;
      }

      let nextRunAt: Date | null;
      try {
        // Calculating from now deliberately coalesces all missed occurrences.
        nextRunAt = nextOccurrence(automation.schedule, now);
      } catch (error) {
        this.releaseLane(decision.release);
        await this.pauseAutomation(automation, now, `Invalid recurrence: ${errorMessage(error)}`);
        this.#logger.error("Paused automation with an invalid schedule", error, {
          automationId: automation.id,
        });
        continue;
      }

      const run: AutomationRun = {
        id: this.#createId(),
        automationId: automation.id,
        scheduledFor: automation.nextRunAt,
        status: "running",
        startedAt: now.toISOString(),
        finishedAt: null,
        threadId: null,
        error: null,
      };
      const claimed = await this.#store
        .claimRun({
          automationId: automation.id,
          expectedNextRunAt: automation.nextRunAt,
          nextRunAt: nextRunAt?.toISOString() ?? null,
          run,
        })
        .catch((error: unknown) => {
          this.releaseLane(decision.release);
          throw error;
        });
      if (!claimed) {
        this.releaseLane(decision.release);
        continue;
      }

      this.launch(automation, run, decision);
      capacity -= 1;
    }
  }

  /**
   * A run starts only while its owner stays authorized, and a heartbeat only
   * once its chat is quiet, since it continues one of the chat's sessions.
   */
  private async acquireLane(automation: AutomationDefinition, now: Date): Promise<LaneDecision> {
    try {
      const channel = this.#channels.get(automation.owner.provider);
      if (channel === undefined || !(await channel.isAuthorized(automation.owner))) {
        return {
          acquired: false,
          pause: true,
          reason: "The messaging provider no longer authorizes this schedule's owner.",
        };
      }
      // A heartbeat revisits a session of the chat's; a cron run has one of its own.
      const decision = this.#conversations.tryAcquireBackground(
        automation.conversation.id,
        automation.threadId === null ? `schedule:${automation.id}` : undefined,
      );
      return decision.acquired
        ? { acquired: true, release: decision.release, signal: decision.signal }
        : { acquired: false, reason: decision.reason, retryAt: decision.retryAt };
    } catch (error) {
      this.#logger.warn("Could not acquire a scheduled-run conversation lease", {
        automationId: automation.id,
        error: errorMessage(error),
      });
      return {
        acquired: false,
        reason: "The conversation lane could not be acquired.",
        retryAt: new Date(now.getTime() + this.#deferralMs),
      };
    }
  }

  private launch(automation: AutomationDefinition, run: AutomationRun, lane: Lane): void {
    const execution = this.execute(automation, run, lane);
    this.#inFlight.set(automation.id, execution);
    void execution
      .finally(() => {
        if (this.#inFlight.get(automation.id) === execution) this.#inFlight.delete(automation.id);
      })
      .catch((error: unknown) => {
        this.#logger.error("Scheduled-run finalization failed", error, {
          automationId: automation.id,
          runId: run.id,
        });
      });
  }

  private async execute(
    automation: AutomationDefinition,
    run: AutomationRun,
    lane: Lane,
  ): Promise<void> {
    let completion:
      | { readonly status: "succeeded" }
      | { readonly status: "failed" | "interrupted"; readonly error: string };
    try {
      await this.runAutomation(automation, run, lane.signal);
      completion = { status: "succeeded" };
    } catch (error) {
      completion = {
        status: this.#stopping ? "interrupted" : "failed",
        error: this.#stopping
          ? "Wirebot stopped before the scheduled run completed."
          : errorMessage(error),
      };
      if (!this.#stopping) {
        this.#logger.error("Scheduled run failed", error, {
          automationId: automation.id,
          runId: run.id,
        });
      }
    }

    try {
      await this.#store.completeRun(run.id, {
        ...completion,
        finishedAt: this.currentDate().toISOString(),
      });
    } catch (error) {
      this.#logger.error("Could not persist scheduled-run completion", error, {
        automationId: automation.id,
        runId: run.id,
      });
    } finally {
      this.releaseLane(lane.release);
    }
  }

  /** Revision-guarded pause; the guard skips automations changed since they were listed. */
  private async pauseAutomation(
    automation: AutomationDefinition,
    now: Date,
    reason: string,
    options: Readonly<{ clearNextRun?: boolean }> = {},
  ): Promise<void> {
    await this.#store.updateAutomation(automation.id, (current) => {
      if (current.revision !== automation.revision || current.nextRunAt !== automation.nextRunAt) {
        return current;
      }
      return {
        ...current,
        status: "paused",
        ...(options.clearNextRun === true ? { nextRunAt: null } : {}),
        deferredUntil: null,
        deferralReason: reason,
        updatedAt: now.toISOString(),
        revision: current.revision + 1,
      };
    });
  }

  private releaseLane(release: () => void): void {
    try {
      release();
    } catch (error) {
      this.#logger.error("Could not release a scheduled-run conversation lease", error);
    }
  }

  private async createAutomation(
    operation: CreateOperation,
    binding: Readonly<{
      id: string;
      owner: ProviderReference;
      conversation: ProviderReference;
      deliveryTarget: ProviderReference;
      threadId: string | null;
    }>,
  ): Promise<Readonly<{ created: boolean; automation: AutomationDefinition }>> {
    const existing = this.#store.getAutomation(binding.id);
    if (existing !== undefined) {
      if (
        !sameReference(existing.owner, binding.owner) ||
        !sameReference(existing.conversation, binding.conversation)
      ) {
        throw new Error("Automation ID collision");
      }
      await this.ensureMemoryFile(existing.id);
      return { created: false, automation: existing };
    }
    if (
      this.listForConversation(binding.owner, binding.conversation).length >=
      maximumAutomationsPerConversation
    ) {
      throw new AutomationManagementError(
        "invalid",
        `This conversation already has ${maximumAutomationsPerConversation} schedules. Delete the finished ones (no next run) or ones no longer wanted first.`,
      );
    }
    const now = this.currentDate();
    const timeZone = operation.time_zone ?? localTimeZone();
    const schedule = {
      rrule: operation.rrule,
      startAt: wholeMinute(operation.start_at ?? now.toISOString()),
      timeZone,
    };
    const nextRunAt = nextOccurrence(schedule, now);
    if (nextRunAt === null) {
      throw new AutomationManagementError("invalid", "The schedule has no future occurrence");
    }
    const automation: AutomationDefinition = {
      id: binding.id,
      owner: binding.owner,
      conversation: binding.conversation,
      deliveryTarget: binding.deliveryTarget,
      name: operation.name,
      prompt: operation.prompt,
      status: "active",
      schedule,
      threadId: binding.threadId,
      model: operation.model ?? null,
      reasoningEffort: operation.reasoning_effort ?? null,
      nextRunAt: nextRunAt.toISOString(),
      lastRunAt: null,
      deferredUntil: null,
      deferralReason: null,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      revision: 0,
    };
    await this.ensureMemoryFile(automation.id);
    await this.#store.putAutomation(automation);
    return { created: true, automation };
  }

  private async updateAutomation(
    operation: UpdateOperation,
    owner: ProviderReference,
    conversation?: ProviderReference,
    expectedRevision?: number,
  ): Promise<AutomationDefinition> {
    if (conversation === undefined) this.requireOwnedAutomation(operation.id, owner);
    else this.requireAccessibleAutomation(operation.id, owner, conversation);
    const now = this.currentDate();
    const updated = await this.#store.updateAutomation(operation.id, (current) => {
      const accessible =
        sameReference(current.owner, owner) &&
        (conversation === undefined || sameReference(current.conversation, conversation));
      if (!accessible) {
        throw new AutomationManagementError("not_found", "Schedule not found");
      }
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw new AutomationManagementError(
          "conflict",
          "This schedule changed since you opened it. Refresh and try again.",
        );
      }
      const schedule = {
        ...current.schedule,
        ...(operation.rrule === undefined ? {} : { rrule: operation.rrule }),
        ...(operation.start_at === undefined ? {} : { startAt: wholeMinute(operation.start_at) }),
        ...(operation.time_zone === undefined ? {} : { timeZone: operation.time_zone }),
      };
      const status = operation.status ?? current.status;
      const candidateNextRunAt = nextOccurrence(schedule, now);
      if (status === "active" && candidateNextRunAt === null) {
        throw new AutomationManagementError(
          "invalid",
          "The updated schedule has no future occurrence",
        );
      }
      return {
        ...current,
        ...(operation.name === undefined ? {} : { name: operation.name }),
        ...(operation.prompt === undefined ? {} : { prompt: operation.prompt }),
        ...(operation.model === undefined ? {} : { model: operation.model }),
        ...(operation.reasoning_effort === undefined
          ? {}
          : { reasoningEffort: operation.reasoning_effort }),
        schedule,
        status,
        nextRunAt: status === "paused" ? null : (candidateNextRunAt?.toISOString() ?? null),
        deferredUntil: null,
        deferralReason: null,
        updatedAt: now.toISOString(),
        revision: current.revision + 1,
      };
    });
    if (updated === undefined) {
      throw new AutomationManagementError("not_found", "Schedule not found");
    }
    return updated;
  }

  /** Carry out an `automation_update` call. */
  public async manage(operation: AutomationOperation, caller: ToolCaller): Promise<unknown> {
    const { owner, conversation } = caller;
    switch (operation.mode) {
      case "view": {
        if (operation.id !== undefined) {
          return summarizeAutomation(this.requireOwnedAutomation(operation.id, owner));
        }
        return {
          automations: this.listForConversation(owner, conversation).map(summarizeAutomation),
        };
      }
      case "create": {
        if (caller.deliveryTarget === undefined) {
          throw new Error("Wirebot cannot write to this chat, so it can have no schedules.");
        }
        const result = await this.createAutomation(operation, {
          id: `auto_${crypto.randomUUID().replaceAll("-", "")}`,
          owner,
          conversation,
          deliveryTarget: caller.deliveryTarget,
          threadId: operation.kind === "heartbeat" ? caller.session : null,
        });
        return {
          created: result.created,
          automation: summarizeAutomation(result.automation),
        };
      }
      case "update": {
        const updated = await this.updateAutomation(operation, owner);
        return { updated: true, automation: summarizeAutomation(updated) };
      }
      case "delete": {
        this.requireOwnedAutomation(operation.id, owner);
        await this.#store.deleteAutomation(operation.id);
        return { deleted: true, id: operation.id };
      }
    }
  }

  /** Run the agent on the schedule's prompt. */
  private async runAutomation(
    automation: AutomationDefinition,
    run: AutomationRun,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const memoryPath = await this.ensureMemoryFile(automation.id);
      await this.#conversations.runScheduled({
        conversationKey: automation.conversation.id,
        connector: automation.conversation.provider,
        prompt: scheduledPrompt(automation, run, memoryPath, this.currentDate()),
        title: `Scheduled: ${automation.name}`,
        session: automation.threadId === null ? undefined : parseSessionKey(automation.threadId),
        invocation: {
          owner: automation.owner,
          deliveryTarget: automation.deliveryTarget,
          run: { id: run.id, name: automation.name },
        },
        model: automation.model ?? undefined,
        effort: automation.reasoningEffort ?? undefined,
        signal,
        started: async (session) => await this.#store.recordRunSession(run.id, sessionKey(session)),
      });
    } catch (error) {
      // A run the chat stopped was stopped by its people, who need not hear of it.
      if (!this.#stopping && !signal.aborted) await this.reportFailure(automation, run, error);
      throw error;
    }
  }

  /** Tell the schedule's chat that a run failed: the run itself may have said nothing. */
  private async reportFailure(
    automation: AutomationDefinition,
    run: AutomationRun,
    error: unknown,
  ): Promise<void> {
    const failure = truncate(`Scheduled run failed: ${errorMessage(error)}`, failureLength);
    const target = automation.deliveryTarget;
    try {
      const channel = this.#channels.get(target.provider);
      if (channel === undefined) throw new Error(`No messaging provider for ${target.provider}`);
      await channel.publish(target, { text: `⏱ ${automation.name}\n\n${failure}` });
    } catch (deliveryError) {
      this.#logger.error("Could not deliver scheduled-run failure", deliveryError, {
        automationId: automation.id,
        runId: run.id,
      });
    }
  }

  private requireAccessibleAutomation(
    id: string,
    owner: ProviderReference,
    conversation: ProviderReference,
  ): AutomationDefinition {
    const automation = this.#store.getAutomation(id);
    if (
      automation === undefined ||
      !sameReference(automation.owner, owner) ||
      !sameReference(automation.conversation, conversation)
    ) {
      throw new Error("Automation not found");
    }
    return automation;
  }

  private requireOwnedAutomation(id: string, owner: ProviderReference): AutomationDefinition {
    const automation = this.#store.getAutomation(id);
    if (automation === undefined || !sameReference(automation.owner, owner)) {
      throw new AutomationManagementError("not_found", "Schedule not found");
    }
    return automation;
  }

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

  private currentDate(): Date {
    const date = this.#now();
    if (!Number.isFinite(date.getTime()))
      throw new Error("Automation clock returned an invalid date");
    return date;
  }
}

function stableAutomationId(...parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\0");
  const value = hash.digest("hex");
  return `auto_${value.slice(0, 32)}`;
}

/** A schedule starts on a whole minute: the first at or after `instant`. */
function wholeMinute(instant: string): string {
  const minute = new Date(Math.ceil(Date.parse(instant) / 60_000) * 60_000).toISOString();
  // The last minute of year 9999 rounds past what the store can hold.
  if (!instantSchema.safeParse(minute).success) {
    throw new AutomationManagementError("invalid", "start_at is too far ahead.");
  }
  return minute;
}

function automationKind(automation: AutomationDefinition): "cron" | "heartbeat" {
  return automation.threadId === null ? "cron" : "heartbeat";
}

function summarizeAutomation(automation: AutomationDefinition): ManagedSchedule {
  return {
    id: automation.id,
    kind: automationKind(automation),
    name: automation.name,
    prompt: automation.prompt,
    status: automation.status,
    rrule: automation.schedule.rrule,
    time_zone: automation.schedule.timeZone,
    start_at: automation.schedule.startAt,
    next_run_at: automation.nextRunAt,
    last_run_at: automation.lastRunAt,
    model: automation.model,
    reasoning_effort: automation.reasoningEffort,
    deferral_reason: automation.deferralReason,
    created_at: automation.createdAt,
    updated_at: automation.updatedAt,
    revision: automation.revision,
  };
}

function validRetryAt(candidate: Date | undefined, now: Date, deferralMs: number): Date {
  if (candidate !== undefined && Number.isFinite(candidate.getTime()) && candidate > now) {
    return candidate;
  }
  return new Date(now.getTime() + deferralMs);
}
