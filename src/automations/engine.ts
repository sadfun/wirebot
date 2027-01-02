/**
 * The runs of the schedules: taking those that are due and working them in the
 * chat's agent without getting in the user's way, then having the run's
 * answer, or its failure, posted in the schedule's chat.
 */
import { join } from "node:path";
import type { Conversations, RunAnswer } from "../conversation/service.js";
import { parseSessionKey, sessionKey } from "../conversation/session.js";
import type { ProviderReference } from "../core/channel.js";
import { seedFile } from "../shared/fs.js";
import type { Logger } from "../shared/logger.js";
import type { RunMessages, RunPlace } from "./answer.js";
import { scheduledPrompt } from "./prompt.js";
import type { AutomationStore, DueAutomation } from "./store.js";
import type { AutomationDefinition, AutomationRun } from "./types.js";

const pollIntervalMs = 30_000;
const notAllowed = "The person it runs for is not let in to its chat any more.";

export interface ScheduledRunsEngineOptions {
  readonly store: AutomationStore;
  readonly conversations: Conversations;
  /** Whether a schedule's owner is still let in to its chat; asked until it is known. */
  readonly mayGoOn: (person: ProviderReference, chat: string) => Promise<boolean>;
  /** What a run says in its chat. */
  readonly messages: RunMessages;
  readonly workspace: string;
  readonly logger: Logger;
}

export class ScheduledRunsEngine {
  readonly #options: ScheduledRunsEngineOptions;
  /** What is being done about the schedules that are due, by their ids: one thing at a time for each. */
  readonly #inFlight = new Map<string, Promise<void>>();
  /** The messengers that are up: a schedule waits for the one it is in. */
  readonly #connected = new Set<string>();
  #timer: NodeJS.Timeout | undefined;

  public constructor(options: ScheduledRunsEngineOptions) {
    this.#options = options;
  }

  /** A messenger is up: what is due of its schedules starts. The runs a restart cut short go on by their turns. */
  public start(connector: string): void {
    const { store, messages, logger } = this.#options;
    for (const { run, automation } of store.runsWithoutTurn()) {
      if (automation.conversation.provider !== connector) continue;
      logger.warn("A restart interrupted a scheduled run", { runId: run.id });
      void messages.giveUp(placeOf(automation, run), run.id);
    }
    this.#connected.add(connector);
    this.#timer ??= setInterval(() => this.startDue(), pollIntervalMs).unref();
    // In a moment: runs that a restart cut short take their places first.
    setImmediate(() => this.startDue());
  }

  public async stop(): Promise<void> {
    clearInterval(this.#timer);
    await this.#options.conversations.interruptScheduled();
    await Promise.all(this.#inFlight.values());
    await this.#options.messages.posted();
  }

  /**
   * Start what is due, without waiting for any of it: a messenger that is slow
   * to say who a schedule's owner is holds up that one alone.
   */
  private startDue(): void {
    for (const automation of this.#options.store.listDue(new Date())) {
      const { id, conversation } = automation;
      if (!this.#connected.has(conversation.provider) || this.#inFlight.has(id)) continue;
      const going = this.startRun(automation)
        .catch((error: unknown) => {
          this.#options.logger.error("Could not start a scheduled run that is due", error);
        })
        .finally(() => this.#inFlight.delete(id));
      this.#inFlight.set(id, going);
    }
  }

  /** Work a run that is due, unless it has to wait: it stays due then, for the next look. */
  private async startRun({ id, owner, conversation }: AutomationDefinition): Promise<void> {
    const { store, conversations, mayGoOn, logger } = this.#options;
    const isAllowed = await mayGoOn(owner, conversation.id);
    // It may have been changed, paused or deleted meanwhile.
    const automation = store.listDue(new Date()).find((due) => due.id === id);
    if (automation === undefined) return;
    if (!isAllowed) {
      logger.warn("Paused a schedule whose owner is not allowed any more", { automationId: id });
      store.pause(automation, notAllowed);
      return;
    }
    // A heartbeat continues one of the chat's sessions; a cron run has a session and a lane of its own.
    const ownLane = automation.threadId === null ? `schedule:${id}` : undefined;
    const lane = conversations.takeForRun(automation.conversation.id, ownLane);
    if (lane === undefined) return;
    store.atWork.add(id);
    try {
      await this.work(automation, lane.signal);
    } finally {
      store.atWork.delete(id);
      lane.release();
    }
  }

  /** A run from its start to its record: its failure is the record's too. */
  private async work(automation: DueAutomation, signal: AbortSignal): Promise<void> {
    const { store, conversations, messages } = this.#options;
    const run: AutomationRun = {
      id: crypto.randomUUID(),
      automationId: automation.id,
      scheduledFor: automation.nextRunAt,
      status: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      threadId: null,
      error: null,
    };
    const answer = this.runAgent(automation, run, signal);
    await answer.catch(() => {
      // One that failed before it began had its turn all the same, unless its schedule is another by now.
      if (!conversations.hasCutShort(signal)) store.claimRun(run, automation);
    });
    await messages.finish(placeOf(automation, run), run.id, signal, answer);
  }

  /** Give the schedule's prompt to the chat's agent, and wait until it is done. */
  private async runAgent(
    automation: DueAutomation,
    run: AutomationRun,
    signal: AbortSignal,
  ): Promise<RunAnswer> {
    const { store, conversations } = this.#options;
    const { id, name, conversation, threadId, owner } = automation;
    const memoryPath = await this.ensureMemoryFile(id);
    const options = {
      model: automation.model ?? undefined,
      thought_level: automation.reasoningEffort ?? undefined,
    };
    return await conversations.runScheduled({
      chat: { conversationKey: conversation.id, connector: conversation.provider },
      session: threadId === null ? undefined : parseSessionKey(threadId),
      title: `Scheduled: ${name}`,
      said: { role: "wirebot", text: scheduledPrompt(automation, run, memoryPath, new Date()) },
      invocation: {
        owner,
        run: { id: run.id, name, apart: threadId === null, options },
      },
      signal,
      // Due until it is on its way, also after a restart.
      kept: ({ ref }) => store.claimRun({ ...run, threadId: sessionKey(ref) }, automation),
    });
  }

  /** What the runs of a schedule tell each other, in a file they read and write themselves. */
  private async ensureMemoryFile(automationId: string): Promise<string> {
    const { workspace } = this.#options;
    const path = join(workspace, ".wirebot", "automations", automationId, "memory.md");
    await seedFile(path, "# Automation memory\n\n");
    return path;
  }
}

function placeOf(automation: AutomationDefinition, { id }: AutomationRun): RunPlace {
  return {
    run: { id, name: automation.name },
    chat: automation.conversation.id,
    connector: automation.conversation.provider,
  };
}
