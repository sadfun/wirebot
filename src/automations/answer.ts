/**
 * What a scheduled run says in its schedule's chat: its answer, its last
 * message, once the run is done (also when the run went on after a task it
 * handed over came back), or that it failed. An answer is kept in the chat's
 * record as posted, where its agent reads it; the word for having nothing to
 * say posts nothing.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { takeAttachments } from "../conversation/attachments.js";
import type { ScheduledRunName } from "../conversation/invocation.js";
import { delivered, stageFiles } from "../conversation/output-files.js";
import { cutShort } from "../conversation/reply.js";
import {
  type Conversations,
  type RunAnswer,
  runStopped,
  wasStopped,
} from "../conversation/service.js";
import type { TranscriptEntry, Transcripts } from "../conversation/transcript.js";
import { cutByRestart, type Turns } from "../conversation/turns.js";
import type { LostFile, MessagingChannel, OutboundMessage } from "../core/channel.js";
import { KeyedSerialQueue, sleep } from "../shared/async.js";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { truncate } from "../shared/text.js";
import type { Atomic } from "../storage/database.js";
import { nothingToSay } from "./prompt.js";
import type { AutomationStore } from "./store.js";

/** A failure's words are the agent's or the system's, which can run long. */
const failureLength = 4_000;

/** How long until a run's end that could not be kept, as on a full disk, is tried again. */
const keptAgainMs = 30_000;

/** The run a message is of, and where it goes. */
export interface RunPlace {
  /** Each of its messages begins with its name, the schedule's. */
  readonly run: Pick<ScheduledRunName, "id" | "name">;
  /** The schedule's chat, whose record keeps the answer. */
  readonly chat: string;
  readonly connector: string;
}

export interface RunMessagesOptions {
  readonly storage: Atomic;
  readonly store: AutomationStore;
  readonly turns: Turns;
  readonly conversations: Conversations;
  readonly channels: readonly MessagingChannel[];
  readonly transcripts: Transcripts;
  /** The workspace, which paths of attached files start from. */
  readonly workspace: string;
  readonly outboundDirectory: string;
  readonly logger: Logger;
}

export class RunMessages {
  readonly #options: RunMessagesOptions;
  /** What is on its way to each chat. */
  readonly #posting = new KeyedSerialQueue();

  public constructor(options: RunMessagesOptions) {
    this.#options = options;
  }

  /**
   * See a turn of a run's (`key`, among the turns) to its end: what it answers
   * is posted, or why there is no answer. With that its turn is over, and the
   * run too when the turn is its own: one whose answer is on record is not
   * worked again. One that the shutdown cuts short stays under way, for the
   * next start to go on with.
   */
  public async finish(
    place: RunPlace,
    key: string,
    signal: AbortSignal,
    answer: Promise<RunAnswer>,
  ): Promise<void> {
    const { transcripts, turns, store, conversations } = this.#options;
    let posted: TranscriptEntry | undefined;
    let error: string | undefined;
    try {
      posted = await this.post(place, await answer, signal);
    } catch (failure) {
      if (conversations.hasCutShort(signal)) return;
      // An answer that could not be posted is a run that failed: nobody heard of it.
      error = errorMessage(failure);
      await this.failed(place, failure, signal);
    }
    void this.keep(() => {
      if (posted !== undefined) transcripts.append(place.chat, posted);
      turns.close(key);
      store.completeRun(key, error);
    });
  }

  /** A turn of a run's that a restart cut short is among the runs at work until it has gone on, or not. */
  public goesOn(key: string, going: Promise<void>): void {
    const { atWork } = this.#options.store;
    atWork.add(key);
    void going.finally(() => atWork.delete(key));
  }

  /** End a run, or a further turn of one's, that a restart cut short and that does not go on. */
  public async giveUp(place: RunPlace, key: string): Promise<void> {
    const { turns, store } = this.#options;
    const found = store.findRun(place.run.id);
    void this.keep(() => {
      turns.close(key);
      store.completeRun(key, cutByRestart);
    });
    // One with more runs to come does its work in the next, but none has what a further turn was told.
    if (key !== place.run.id || found?.automation.nextRunAt === null)
      await this.failure(place, cutByRestart);
  }

  /** Settles once all on its way is posted: one that is kept as posted is not worked again. */
  public async posted(): Promise<void> {
    await this.#posting.settled();
  }

  /** Keep how a run ended: at once, or when there is room again, as its schedule waits for that. */
  private async keep(write: () => void): Promise<void> {
    const { storage, conversations, logger } = this.#options;
    do {
      try {
        storage.transaction(write);
        return;
      } catch (error) {
        logger.error("Could not record how a scheduled run ended", error);
        await sleep(keptAgainMs);
      }
    } while (!conversations.isStopping);
  }

  /** Post a run's answer, once its turn has ended by itself. Resolves with what its chat's record keeps of it. */
  private async post(
    place: RunPlace,
    { reply, agent, model, sessionId }: RunAnswer,
    signal: AbortSignal,
  ): Promise<TranscriptEntry | undefined> {
    const { run } = place;
    if (reply.ended === "stopped") throw runStopped();
    // Cut short, it may not have said what it had to: it fails, which its chat is told.
    const reason = cutShort(reply);
    if (reason !== undefined) throw new Error(reason);
    const words = reply.text.trim();
    if (words.length === 0 || words === nothingToSay) return undefined;
    const { text, paths } = takeAttachments(words);
    const staging = join(this.#options.outboundDirectory, crypto.randomUUID());
    try {
      const { workspace } = this.#options;
      const { files, unattached } = await stageFiles({ workspace, attached: paths }, staging);
      const message: OutboundMessage = {
        text: [`⏱ ${run.name}`, text, unattached && `⚠️ ${unattached}`].filter(Boolean).join("\n\n"),
        ...(files.length === 0 ? {} : { attachments: files }),
        action: { label: "Continue this run", command: { name: "continue", args: run.id } },
      };
      if (signal.aborted) throw runStopped();
      const sent = delivered(files, await this.publish(place, message));
      return {
        at: new Date().toISOString(),
        role: "agent",
        agent,
        ...(model === undefined ? {} : { model }),
        session: sessionId,
        ...(sent.length === 0 ? {} : { files: sent }),
        text: message.text,
      };
    } finally {
      void rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * A run that did not get to its end: its chat is told why, unless someone
   * stopped it (`signal`, or a stop that cancelled its turn), whose people need
   * not hear of it.
   */
  private async failed(place: RunPlace, error: unknown, signal: AbortSignal): Promise<void> {
    if (signal.aborted || wasStopped(error)) return;
    this.#options.logger.error("Scheduled run failed", error, { runId: place.run.id });
    await this.failure(place, errorMessage(error));
  }

  /** Tell the schedule's chat that a run failed: the run itself may have said nothing. */
  private async failure(place: RunPlace, error: string): Promise<void> {
    const { run } = place;
    const failure = truncate(`Scheduled run failed: ${error}`, failureLength);
    try {
      await this.publish(place, { text: `⏱ ${run.name}\n\n${failure}` });
    } catch (deliveryError) {
      this.#options.logger.error("Could not deliver scheduled-run failure", deliveryError, {
        runId: run.id,
      });
    }
  }

  private async publish(
    { chat, connector }: RunPlace,
    message: OutboundMessage,
  ): Promise<readonly LostFile[]> {
    const channel = this.#options.channels.find(({ name }) => name === connector);
    if (channel === undefined) throw new Error(`No messaging provider for ${connector}`);
    return await this.#posting.run(chat, async () => await channel.publish(chat, message));
  }
}
