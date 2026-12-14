/**
 * One reply in a chat: what an agent does from the moment it starts working
 * until it goes idle, rendered from its ACP session updates. Text streams as
 * the reply; text the agent wrote before a later tool call turns into
 * progress, so the reply is what it wrote after its last tool call. Thoughts,
 * tool calls and the plan show as progress, files it produced are attached.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ContentBlock,
  IdleStateUpdate,
  SessionUpdate,
  ToolCallContent,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { known } from "../acp/known.js";
import type {
  OutboundAttachment,
  OutboundStream,
  ProgressPlanStep,
  ProgressSnapshot,
} from "../core/channel.js";
import { deferred } from "../shared/async.js";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { type ImageBlock, imageExtension, planSteps, textOf } from "./content.js";
import type { Invocation } from "./invocation.js";
import { resolveOutboundAttachments, unavailableAttachmentsWarning } from "./output-files.js";

export interface RenderContext {
  readonly agentName: string;
  readonly workspace: string;
  readonly outboundDirectory: string;
  readonly logger: Logger;
}

/** What a finished reply delivered, for callers that act on it (scheduled runs). */
export interface FinishedReply {
  /** Why the agent stopped, when it says. */
  readonly stopReason: string | undefined;
  readonly text: string;
  readonly attachments: readonly OutboundAttachment[];
  readonly unavailableAttachments: readonly string[];
  dispose(): Promise<void>;
}

interface Message {
  text: string;
}

export class ReplyView {
  /** Who the reply is for; follows the newest message that joined it. */
  public invocation: Invocation;
  public readonly result = deferred<FinishedReply>();
  readonly #stream: OutboundStream;
  readonly #context: RenderContext;
  readonly #directory: string;
  /** Messages since the last tool call: the reply so far. */
  readonly #answer = new Map<string, Message>();
  readonly #thoughts = new Map<string, string>();
  readonly #tools = new Map<string, string>();
  /** Images by the message or tool call that holds them, replaced with it. */
  readonly #images = new Map<string, readonly ImageBlock[]>();
  #commentary = "";
  #plan: readonly ProgressPlanStep[] = [];
  #status: string | undefined;
  #compacted = false;
  #ended = false;
  /** Whether the caller that sent the message reads the reply, and so disposes of its files. */
  readonly #claimed: boolean;

  public constructor(
    stream: OutboundStream,
    invocation: Invocation,
    context: RenderContext,
    claimed: boolean,
  ) {
    this.#stream = stream;
    this.invocation = invocation;
    this.#context = context;
    this.#claimed = claimed;
    this.#directory = join(context.outboundDirectory, crypto.randomUUID());
    void this.result.promise.catch(() => undefined);
  }

  public get unattended(): boolean {
    return this.invocation.responder === undefined;
  }

  public async start(): Promise<void> {
    await this.#stream.start();
  }

  public apply(update: SessionUpdate): void {
    if (this.#ended) return;
    const event = known(update, "sessionUpdate");
    switch (event.sessionUpdate) {
      case "agent_message_chunk":
        this.appendText(event.messageId, event.content);
        return;
      case "agent_message":
        // An upsert without content leaves the message's text as it is.
        if (event.content !== undefined) this.replaceText(event.messageId, event.content ?? []);
        return;
      case "agent_thought_chunk":
        this.think(event.messageId, textOf([event.content]), true);
        return;
      case "agent_thought":
        if (event.content !== undefined) {
          this.think(event.messageId, textOf(event.content ?? []), false);
        }
        return;
      case "tool_call_update":
        this.toolCall(event.toolCallId, event.title, event.content);
        return;
      case "plan_update":
        this.setPlan(planSteps(event.plan));
        return;
      case "plan_removed":
        this.setPlan([]);
        return;
      case "compaction_update":
        this.#compacted ||= event.status === "completed";
        this.setStatus(event.status === "completed" ? undefined : "Compacting context…");
        return;
      case "notice":
        this.setStatus(event.title);
        return;
      default:
    }
  }

  /** A status line over the progress view, such as waiting for the user. */
  public setStatus(status: string | undefined): void {
    if (status === this.#status) return;
    this.#status = status;
    this.publish();
  }

  /** The agent went idle: deliver what it did. */
  public async finish(idle: IdleStateUpdate): Promise<void> {
    if (this.#ended) return;
    const stop = known(idle, "stopReason");
    if (stop.stopReason === "error") {
      this.fail(new Error(stop.error?.message ?? "The turn failed."));
      return;
    }
    this.#ended = true;
    try {
      this.result.resolve(await this.deliver(idle));
    } catch (error) {
      this.#context.logger.error("Could not deliver a reply", error);
      await this.#stream.fail(this.errorText(errorMessage(error))).catch(() => undefined);
      await this.dispose();
      this.result.reject(error);
    }
  }

  /** The reply cannot complete, for example because the agent's process ended. */
  public fail(error: Error): void {
    if (this.#ended) return;
    this.#ended = true;
    void this.#stream.fail(this.errorText(error.message)).catch(() => undefined);
    void this.dispose();
    this.result.reject(error);
  }

  private async deliver(idle: IdleStateUpdate): Promise<FinishedReply> {
    const stopReason = idle.stopReason ?? undefined;
    const text = this.answerText();
    const generated = join(this.#directory, "generated");
    const images = await this.writeImages(generated);
    const resolution = await resolveOutboundAttachments(
      this.#context.workspace,
      generated,
      join(this.#directory, "staged"),
      text,
      images,
    );
    if (!this.unattended) {
      await this.#stream.complete(
        this.deliveryText(stopReason, text, resolution.unavailable),
        resolution.attachments,
      );
    }
    // Files stay only for a caller that sends the reply on itself, such as a scheduled run.
    if (!(this.unattended && this.#claimed)) await this.dispose();
    return {
      stopReason,
      text,
      attachments: resolution.attachments,
      unavailableAttachments: resolution.unavailable,
      dispose: async () => await this.dispose(),
    };
  }

  /** Remove the reply's files: generated images and attachments staged for the chat. */
  private async dispose(): Promise<void> {
    await rm(this.#directory, { recursive: true, force: true }).catch(() => undefined);
  }

  private deliveryText(
    stopReason: string | undefined,
    text: string,
    unavailable: readonly string[],
  ): string {
    const delivered = unavailableAttachmentsWarning(text, unavailable);
    if (delivered.length > 0) {
      return stopReason === "max_tokens" || stopReason === "max_turn_requests"
        ? `${delivered}\n\n(${this.#context.agentName} stopped at its limit for one turn.)`
        : delivered;
    }
    if (stopReason === "cancelled") return "Stopped.";
    if (stopReason === "refusal") return `${this.#context.agentName} declined to continue.`;
    return this.#compacted ? "Context compacted." : "";
  }

  private appendText(messageId: string, content: ContentBlock): void {
    const block = known(content, "type");
    if (block.type === "image") {
      const key = `message:${messageId}`;
      this.#images.set(key, [...(this.#images.get(key) ?? []), block]);
      return;
    }
    const delta = textOf([content]);
    if (delta.length === 0) return;
    const message = this.#answer.get(messageId);
    this.#stream.appendFinal(
      message === undefined && this.#answer.size > 0 ? `\n\n${delta}` : delta,
    );
    this.#answer.set(messageId, { text: `${message?.text ?? ""}${delta}` });
  }

  private replaceText(messageId: string, content: readonly ContentBlock[]): void {
    this.#images.set(
      `message:${messageId}`,
      content.flatMap((received) => {
        const block = known(received, "type");
        return block.type === "image" ? [block] : [];
      }),
    );
    this.#answer.set(messageId, { text: textOf(content) });
    this.restreamAnswer();
  }

  private think(messageId: string, text: string, append: boolean): void {
    this.#thoughts.set(messageId, append ? `${this.#thoughts.get(messageId) ?? ""}${text}` : text);
    this.publish();
  }

  /** A tool call ends the reply so far: what came before it was commentary. */
  private toolCall(
    id: string,
    title: string | null | undefined,
    content: ToolCallContent[] | null | undefined,
  ): void {
    if (content != null) {
      this.#images.set(
        `tool:${id}`,
        content.flatMap((received) => {
          const block = known(received, "type");
          const inner = block.type === "content" ? known(block.content, "type") : undefined;
          return inner?.type === "image" ? [inner] : [];
        }),
      );
    }
    if (!this.#tools.has(id) && this.#answer.size > 0) {
      this.#commentary = this.answerText();
      this.#answer.clear();
      this.#stream.clearFinal?.();
    }
    if (title != null && title.length > 0) this.#tools.set(id, title);
    else if (!this.#tools.has(id)) this.#tools.set(id, "Working");
    this.publish();
  }

  private setPlan(plan: readonly ProgressPlanStep[]): void {
    this.#plan = plan;
    this.publish();
  }

  private answerText(): string {
    return [...this.#answer.values()]
      .map((message) => message.text.trim())
      .filter((text) => text.length > 0)
      .join("\n\n");
  }

  private restreamAnswer(): void {
    this.#stream.clearFinal?.();
    const text = this.answerText();
    if (text.length > 0) this.#stream.appendFinal(text);
  }

  private publish(): void {
    if (this.unattended) return;
    const thought = [...this.#thoughts.values()].findLast((text) => text.trim().length > 0);
    const summary = this.#status ?? (thought === undefined ? undefined : lastParagraph(thought));
    const progress: ProgressSnapshot = {
      ...(summary === undefined ? {} : { summary }),
      ...(this.#commentary.length === 0 ? {} : { message: this.#commentary }),
      actions: [...this.#tools.values()].map((label) => ({ label })),
      plan: this.#plan,
    };
    this.#stream.setProgress(progress);
  }

  private async writeImages(directory: string): Promise<readonly string[]> {
    const images = [...this.#images.values()].flat();
    if (images.length === 0) return [];
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return await Promise.all(
      images.map(async (image, index) => {
        const path = join(directory, `image-${index + 1}.${imageExtension(image)}`);
        await writeFile(path, Buffer.from(image.data, "base64"), { mode: 0o600 });
        return path;
      }),
    );
  }

  private errorText(message: string): string {
    return `${this.#context.agentName} error: ${message}`;
  }
}

function lastParagraph(text: string): string {
  const paragraphs = text.split(/\n\s*\n/u).map((paragraph) => paragraph.trim());
  return paragraphs.findLast((paragraph) => paragraph.length > 0) ?? text.trim();
}

export const silentStream: OutboundStream = {
  start: async () => undefined,
  setProgress: () => undefined,
  appendFinal: () => undefined,
  complete: async () => undefined,
  fail: async () => undefined,
};
