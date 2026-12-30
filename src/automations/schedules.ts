/**
 * The schedules of this Wirebot, for everyone who may use it: one list for
 * all chats, which any allowed person reads and changes. Running them is the
 * engine's.
 */
import { createHash } from "node:crypto";
import type { Conversations } from "../conversation/service.js";
import { parseSessionKey } from "../conversation/session.js";
import { type MessagingChannel, type ProviderReference, sameReference } from "../core/channel.js";
import type { Chats } from "../core/chats.js";
import { localTimeZone } from "../shared/environment.js";
import { inOrder } from "./listing.js";
import type { ScheduleChanges, ScheduleInput, ScheduleTimes } from "./operations.js";
import { nextRun } from "./recurrence.js";
import type { AutomationStore } from "./store.js";
import type { AutomationDefinition, AutomationSchedule } from "./types.js";
import { momentWords, scheduleWords } from "./words.js";

const maximumPerChat = 100;

/** A schedule as agents and the web app read it. */
export type ManagedSchedule = {
  readonly id: string;
  /** `cron` starts a fresh session on every run; `heartbeat` goes on in one. */
  readonly kind: "cron" | "heartbeat";
  readonly name: string;
  readonly prompt: string;
  readonly status: "active" | "paused";
  /** A run is under way. */
  readonly running: boolean;
  /** Why a run that is due waits, or why Wirebot paused the schedule. */
  readonly reason: string | null;
  /** When it runs, in words. */
  readonly when: string;
  readonly time_zone: string;
  readonly next_run_at: string | null;
  readonly last_run_at: string | null;
  /** The chat it speaks in, by its id among the chats. */
  readonly chat: { readonly id: string; readonly title?: string };
  readonly model: string | null;
  readonly reasoning_effort: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly revision: number;
} & (
  | { readonly rrule: string; readonly start_at: string; readonly run_at?: never }
  | { readonly run_at: string; readonly rrule?: never; readonly start_at?: never }
);

export class ScheduleError extends Error {
  public override readonly name = "ScheduleError";
  public readonly code: "conflict" | "forbidden" | "invalid" | "not_found";

  public constructor(code: ScheduleError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

/** Whose a new schedule is, and where it speaks. */
export interface ScheduleBinding {
  readonly owner: ProviderReference;
  readonly conversation: ProviderReference;
  readonly deliveryTarget: ProviderReference;
  /** The session its runs continue; without one each run starts its own. */
  readonly session?: string;
}

/** Who asks for schedules: a person of the workspace's messengers, or an admin of every workspace. */
export type ScheduleAsker = ProviderReference | "admin";

export interface SchedulesOptions {
  readonly store: AutomationStore;
  readonly conversations: Conversations;
  readonly channels: readonly MessagingChannel[];
  readonly chats: Chats;
}

/** Whether a messenger still lets the person use Wirebot. */
export async function isAllowed(
  channels: readonly MessagingChannel[],
  person: ProviderReference,
): Promise<boolean> {
  const channel = channels.find((candidate) => candidate.name === person.provider);
  return (await channel?.isAuthorized(person)) ?? false;
}

export class Schedules {
  readonly #store: AutomationStore;
  readonly #conversations: Conversations;
  readonly #channels: readonly MessagingChannel[];
  readonly #chats: Chats;

  public constructor(options: SchedulesOptions) {
    this.#store = options.store;
    this.#conversations = options.conversations;
    this.#channels = options.channels;
    this.#chats = options.chats;
  }

  public async list(person: ScheduleAsker): Promise<readonly ManagedSchedule[]> {
    await this.requireAllowed(person);
    return inOrder(this.#store.listAutomations().map((automation) => this.described(automation)));
  }

  public async find(person: ProviderReference, id: string): Promise<ManagedSchedule> {
    await this.requireAllowed(person);
    const automation = this.#store.getAutomation(id);
    if (automation === undefined) throw notFound();
    return this.described(automation);
  }

  /** Make a schedule. The same `attempt` of a person makes one schedule, however often it is sent. */
  public async create(
    input: ScheduleInput,
    binding: ScheduleBinding,
    attempt?: string,
  ): Promise<ManagedSchedule> {
    await this.requireAllowed(binding.owner);
    const id = attempt === undefined ? newId() : attemptId(binding.owner, attempt);
    const made = this.#store.getAutomation(id);
    if (made !== undefined) return this.described(made);

    const { conversation } = binding;
    const inChat = this.#store
      .listAutomations()
      .filter((automation) => sameReference(automation.conversation, conversation));
    if (inChat.length >= maximumPerChat) {
      throw new ScheduleError(
        "invalid",
        `This chat already has ${maximumPerChat} schedules. Delete those that are over or no longer wanted first.`,
      );
    }

    const now = new Date();
    const schedule = requestedSchedule(input, undefined, now);
    const automation: AutomationDefinition = {
      id,
      owner: binding.owner,
      conversation,
      deliveryTarget: binding.deliveryTarget,
      name: input.name,
      prompt: input.prompt,
      status: "active",
      schedule,
      threadId: binding.session ?? null,
      model: input.model ?? null,
      reasoningEffort: input.reasoning_effort ?? null,
      nextRunAt: requiredNextRun(schedule, now),
      lastRunAt: null,
      deferredUntil: null,
      deferralReason: null,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      revision: 0,
    };
    await this.#store.putAutomation(automation);
    return this.described(automation);
  }

  /** Change what is given and leave the rest; with `expectedRevision`, only if nobody else did since. */
  public async update(
    person: ScheduleAsker,
    id: string,
    changes: ScheduleChanges,
    expectedRevision?: number,
  ): Promise<ManagedSchedule> {
    await this.requireAllowed(person);
    const updated = await this.#store.updateAutomation(id, (current) => {
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw new ScheduleError(
          "conflict",
          "This schedule changed since you opened it. Refresh and try again.",
        );
      }
      return changed(current, changes, new Date());
    });
    if (updated === undefined) throw notFound();
    return this.described(updated);
  }

  /** Delete a schedule for good, with the record of its runs. */
  public async delete(person: ScheduleAsker, id: string): Promise<void> {
    await this.requireAllowed(person);
    if (!(await this.#store.deleteAutomation(id))) throw notFound();
  }

  /** Move a chat to the session of a run that spoke in it. */
  public async continueRun(
    person: ProviderReference,
    conversation: ProviderReference,
    runId: string,
  ): Promise<Readonly<{ automationName: string; changed: boolean }>> {
    await this.requireAllowed(person);
    const found = this.#store.findRun(runId);
    if (found === undefined || !sameReference(found.automation.conversation, conversation)) {
      throw new ScheduleError("not_found", "This scheduled run is not on record any more.");
    }
    const { run, automation } = found;
    if (run.threadId === null) throw new Error("The scheduled run has no session to continue.");
    const changed = await this.#conversations.activate(
      { conversationKey: conversation.id, connector: conversation.provider },
      parseSessionKey(run.threadId),
    );
    return { automationName: automation.name, changed };
  }

  /** The list is everyone's who may use Wirebot, whoever asks for it and however, and nobody else's. */
  private async requireAllowed(person: ScheduleAsker): Promise<void> {
    if (person === "admin" || (await isAllowed(this.#channels, person))) return;
    throw new ScheduleError("forbidden", "Schedules are for the people who may use this Wirebot.");
  }

  private described(automation: AutomationDefinition): ManagedSchedule {
    const { schedule, conversation } = automation;
    const title = this.#chats.titleOf(conversation.id);
    return {
      id: automation.id,
      kind: automation.threadId === null ? "cron" : "heartbeat",
      name: automation.name,
      prompt: automation.prompt,
      status: automation.status,
      running: this.#store.isRunning(automation.id),
      reason: automation.deferralReason,
      when: scheduleWords(schedule),
      ...(schedule.type === "once"
        ? { run_at: schedule.runAt }
        : { rrule: schedule.rrule, start_at: schedule.startAt }),
      time_zone: schedule.timeZone,
      next_run_at: automation.nextRunAt,
      last_run_at: automation.lastRunAt,
      chat: { id: conversation.id, ...(title === undefined ? {} : { title }) },
      model: automation.model,
      reasoning_effort: automation.reasoningEffort,
      created_at: automation.createdAt,
      updated_at: automation.updatedAt,
      revision: automation.revision,
    };
  }
}

function changed(
  current: AutomationDefinition,
  changes: ScheduleChanges,
  now: Date,
): AutomationDefinition {
  const schedule = requestedSchedule(changes, current.schedule, now);
  const moved = JSON.stringify(schedule) !== JSON.stringify(current.schedule);
  // A one-off given a time is meant to run then, also one that ran and failed.
  const status =
    changes.status ?? (moved && changes.run_at !== undefined ? "active" : current.status);
  const next = {
    ...current,
    name: changes.name ?? current.name,
    prompt: changes.prompt ?? current.prompt,
    model: changes.model === undefined ? current.model : changes.model,
    reasoningEffort:
      changes.reasoning_effort === undefined ? current.reasoningEffort : changes.reasoning_effort,
    schedule,
    status,
    updatedAt: now.toISOString(),
    revision: current.revision + 1,
  };
  // Neither moved nor paused nor resumed, it stays due when it was, a run that waits included.
  if (!moved && status === current.status) return next;
  // New times are checked also while it is paused; an old one may well be over then.
  const nextRunAt = moved || status === "active" ? requiredNextRun(schedule, now) : null;
  return {
    ...next,
    nextRunAt: status === "active" ? nextRunAt : null,
    deferredUntil: null,
    deferralReason: null,
  };
}

/** The schedule that is asked for. A change leaves what it does not give as it was. */
function requestedSchedule(
  times: ScheduleTimes,
  current: AutomationSchedule | undefined,
  now: Date,
): AutomationSchedule {
  const timeZone = times.time_zone ?? current?.timeZone ?? localTimeZone();
  if (times.run_at !== undefined) {
    if (times.rrule !== undefined || times.start_at !== undefined) {
      throw invalid("Give run_at for a single run, or rrule and start_at for repeated ones.");
    }
    return { type: "once", runAt: new Date(times.run_at).toISOString(), timeZone };
  }
  const known = current?.type === "recurring" ? current : undefined;
  const rrule = times.rrule ?? known?.rrule;
  if (rrule !== undefined) {
    const startAt = times.start_at ?? known?.startAt ?? now.toISOString();
    return { type: "recurring", rrule, startAt: wholeMinute(startAt), timeZone };
  }
  if (current?.type !== "once" || times.start_at !== undefined) {
    throw invalid(
      "Give run_at for a single run, or rrule for repeated ones, start_at only with it.",
    );
  }
  return { ...current, timeZone };
}

function requiredNextRun(schedule: AutomationSchedule, now: Date): string {
  const next = nextRun(schedule, now);
  if (next !== null) return next.toISOString();
  if (schedule.type === "recurring") throw invalid("This rule has no run to come.");
  const { runAt, timeZone } = schedule;
  const words = (moment: string): string => momentWords(moment, timeZone);
  throw invalid(
    `Its time, ${words(runAt)}, has passed: it is ${words(now.toISOString())} now (${timeZone}). Give it a time to come.`,
  );
}

/** A rule counts from a whole minute: the first at or after `instant`. */
function wholeMinute(instant: string): string {
  return new Date(Math.ceil(Date.parse(instant) / 60_000) * 60_000).toISOString();
}

function newId(): string {
  return `auto_${crypto.randomUUID().replaceAll("-", "")}`;
}

function attemptId(owner: ProviderReference, attempt: string): string {
  const hash = createHash("sha256");
  for (const part of ["miniapp", owner.provider, owner.id, attempt]) hash.update(part).update("\0");
  return `auto_${hash.digest("hex").slice(0, 32)}`;
}

function invalid(message: string): ScheduleError {
  return new ScheduleError("invalid", message);
}

function notFound(): ScheduleError {
  return new ScheduleError("not_found", "Schedule not found");
}
