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
import { delivered, stageFiles, unattachedText } from "../conversation/output-files.js";
import { cutShort } from "../conversation/reply.js";
import { type RunAnswer, runStopped, wasStopped } from "../conversation/service.js";
import type { Transcripts } from "../conversation/transcript.js";
import type {
  LostFile,
  MessagingChannel,
  OutboundMessage,
  ProviderReference,
} from "../core/channel.js";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { truncate } from "../shared/text.js";
import { nothingToSay } from "./prompt.js";

/** A failure's words are the agent's or the system's, which can run long. */
const failureLength = 4_000;

/** The run a message is of, and where it goes. */
export interface RunPlace {
  readonly runId: string;
  /** The schedule's name, which each of its messages begins with. */
  readonly name: string;
  readonly target: ProviderReference;
  /** The chat whose record keeps the answer. */
  readonly chat: string;
}

export interface RunMessagesOptions {
  readonly channels: readonly MessagingChannel[];
  readonly transcripts: Transcripts;
  /** The workspace, which paths of attached files start from. */
  readonly workspace: string;
  readonly outboundDirectory: string;
  readonly logger: Logger;
}

export class RunMessages {
  readonly #options: RunMessagesOptions;

  public constructor(options: RunMessagesOptions) {
    this.#options = options;
  }

  /**
   * Post a run's answer, once its turn has ended by itself. A run that did
   * not get to its end throws: its turn was stopped or cut short, `signal`
   * stopped it before the answer went, or the answer could not go.
   */
  public async answer(place: RunPlace, answer: RunAnswer, signal: AbortSignal): Promise<void> {
    const { reply } = answer;
    if (reply.ended === "stopped") throw runStopped();
    // Cut short, it may not have said what it had to: it fails, which its chat is told.
    const reason = cutShort(reply);
    if (reason !== undefined) throw new Error(reason);
    const words = reply.text.trim();
    if (words.length === 0 || words === nothingToSay) return;
    const { text, paths } = takeAttachments(words);
    const staging = join(this.#options.outboundDirectory, crypto.randomUUID());
    try {
      const { workspace } = this.#options;
      const { files, unavailable } = await stageFiles({ workspace, attached: paths }, staging);
      const unattached = unattachedText(unavailable);
      const message: OutboundMessage = {
        text: [`⏱ ${place.name}`, text, unattached && `⚠️ ${unattached}`]
          .filter(Boolean)
          .join("\n\n"),
        ...(files.length === 0 ? {} : { attachments: files }),
        actions: [{ label: "Continue this run", command: { name: "continue", args: place.runId } }],
      };
      if (signal.aborted) throw runStopped();
      const lost = await this.publish(place.target, message);
      await this.record(place, answer, message.text, delivered(files, lost));
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * A run that did not get to its end: its chat is told why, unless someone
   * stopped it (`signal`, or a stop that cancelled its turn), whose people need
   * not hear of it. Returns the reason, for the run's record.
   */
  public async failed(place: RunPlace, error: unknown, signal: AbortSignal): Promise<string> {
    const reason = errorMessage(error);
    if (signal.aborted || wasStopped(error)) return reason;
    this.#options.logger.error("Scheduled run failed", error, { runId: place.runId });
    await this.failure(place, reason);
    return reason;
  }

  /** Tell the schedule's chat that a run failed: the run itself may have said nothing. */
  public async failure(place: RunPlace, error: string): Promise<void> {
    const failure = truncate(`Scheduled run failed: ${error}`, failureLength);
    try {
      await this.publish(place.target, { text: `⏱ ${place.name}\n\n${failure}` });
    } catch (deliveryError) {
      this.#options.logger.error("Could not deliver scheduled-run failure", deliveryError, {
        runId: place.runId,
      });
    }
  }

  /** Posted, the answer is the run's whatever the record makes of it: a failure here only logs. */
  private async record(
    place: RunPlace,
    { agent, model, sessionId }: RunAnswer,
    text: string,
    files: readonly string[],
  ): Promise<void> {
    try {
      await this.#options.transcripts.append(place.chat, {
        at: new Date().toISOString(),
        role: "agent",
        agent,
        ...(model === undefined ? {} : { model }),
        session: sessionId,
        ...(files.length === 0 ? {} : { files }),
        text,
      });
    } catch (error) {
      this.#options.logger.error(
        "Could not keep a scheduled run's answer in its chat's record",
        error,
        {
          runId: place.runId,
        },
      );
    }
  }

  private async publish(
    target: ProviderReference,
    message: OutboundMessage,
  ): Promise<readonly LostFile[]> {
    const channel = this.#options.channels.find((candidate) => candidate.name === target.provider);
    if (channel === undefined) throw new Error(`No messaging provider for ${target.provider}`);
    return await channel.publish(target, message);
  }
}
