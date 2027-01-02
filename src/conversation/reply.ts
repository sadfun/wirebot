/**
 * One reply in a chat: what an agent does from the moment it starts working
 * until it goes idle, rendered from its ACP session updates. Text streams as
 * the reply; text the agent wrote before a later tool call turns into
 * progress, so the reply is what it wrote after its last tool call. Thoughts,
 * tool calls and the plan show as progress; the files it attached and the
 * images it made go with the reply. In bot mode the agent writes to the person
 * with a tool (send-tool.ts), and the reply shows none of this: only that the
 * agent is about to write, and why its work ended when not by itself.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ContentBlock,
  IdleStateUpdate,
  SessionUpdate,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { known } from "../acp/known.js";
import type { OutboundStream, ProgressPlanStep, ProgressSnapshot } from "../core/channel.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { previewText, takeAttachments } from "./attachments.js";
import { type ImageBlock, imageExtension, planSteps, textOf } from "./content.js";
import { sendToolName } from "./context.js";
import type { Invocation } from "./invocation.js";
import { delivered, lostText, stageFiles } from "./output-files.js";
import { Typing } from "./typing.js";
import { WorkLog, type WorkSoFar } from "./work-log.js";

export interface RenderContext {
  readonly agentName: string;
  readonly workspace: string;
  readonly outboundDirectory: string;
  readonly botMode: boolean;
  readonly logger: Logger;
}

/** How a reply ended: one just now, or one on the chat's record. */
export type Ending = Partial<Pick<FinishedReply, "ended" | "failure">>;

/** A reply that has ended, however it did. */
export interface FinishedReply {
  readonly at: string;
  /** How it ended, when not by itself: `limit`, at what the agent does in one turn. */
  readonly ended: "stopped" | "failed" | "limit" | undefined;
  /** What went wrong, when the turn failed or the reply could not be delivered. */
  readonly failure: string | undefined;
  /** What the agent last wrote; to nobody watching, with its attachments as it named them. */
  readonly text: string;
  /** Nobody in the chat was sent the text: in bot mode it is the agent's own. */
  readonly unsent: boolean;
  /** The names of the files delivered. */
  readonly files: readonly string[];
  /** What it attached that could not go, and why. */
  readonly unattached: string | undefined;
  /** What the agent did before its answer, step by step. */
  readonly did: readonly string[] | undefined;
}

/** Why work did not end by itself, in a sentence; undefined when it did. */
export function cutShort(reply: Ending): string | undefined {
  switch (reply.ended) {
    case undefined:
      return undefined;
    case "stopped":
      return "It was stopped.";
    case "limit":
      return "It reached its limit for one turn.";
    case "failed":
      return reply.failure ?? "It declined to go on.";
  }
}

export class ReplyView {
  /** Who the reply is for; follows the newest message that joined it. */
  public invocation: Invocation;
  /** In bot mode: the text is the output of an agent's own command, which nobody else would show. */
  public isOutput = false;
  /** In bot mode: shown while the agent is about to write. */
  public readonly typing = new Typing(() => this.invocation.responder);
  readonly #result = Promise.withResolvers<FinishedReply>();
  readonly #stream: OutboundStream;
  readonly #context: RenderContext;
  readonly #directory: string;
  readonly #work = new WorkLog();
  /** Messages since the last tool call, by id: the reply so far. */
  readonly #answer = new Map<string, string>();
  readonly #thoughts = new Map<string, string>();
  /** Images by the message or tool call that holds them, replaced with it. */
  readonly #images = new Map<string, readonly ImageBlock[]>();
  #commentary = "";
  /** What it wrote before its latest tool call, whole. */
  #lastWords = "";
  #plan: readonly ProgressPlanStep[] = [];
  #status: string | undefined;
  #compacted = false;
  #ended = false;

  public constructor(stream: OutboundStream, invocation: Invocation, context: RenderContext) {
    this.#stream = stream;
    this.invocation = invocation;
    this.#context = context;
    this.#directory = join(context.outboundDirectory, crypto.randomUUID());
  }

  /** Settles once the reply has ended, for a caller that waits for it. */
  public get result(): Promise<FinishedReply> {
    return this.#result.promise;
  }

  public get unattended(): boolean {
    return this.invocation.responder === undefined;
  }

  /** Whether it holds an answer: words no tool call has followed. */
  public get answered(): boolean {
    return this.answerText().length > 0;
  }

  /** In bot mode the agent's text is its own. */
  private get isPrivate(): boolean {
    return this.#context.botMode && !this.isOutput;
  }

  /** What the agent has done for it so far. */
  public get soFar(): WorkSoFar {
    return this.#work.soFar;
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
        this.toolCall(event);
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
        this.#work.apply(update);
    }
  }

  /** A status line over the progress view, such as waiting for the user. */
  public setStatus(status: string | undefined): void {
    if (status === this.#status) return;
    this.#status = status;
    this.typing.stop();
    this.publish();
  }

  /** The chat asks this as a question of its own: the message that says the same leaves the reply. */
  public askedApart(question: string): void {
    for (const [id, text] of this.#answer) {
      if (text.includes(question)) this.#answer.delete(id);
    }
    this.publish();
  }

  /** The agent went idle: deliver what it did. Undefined when the reply had ended before. */
  public async finish(idle: IdleStateUpdate): Promise<FinishedReply | undefined> {
    const stop = known(idle, "stopReason");
    if (stop.stopReason === "error") {
      return this.fail(new Error(stop.error?.message ?? "The turn failed."));
    }
    if (this.#ended) return undefined;
    this.#ended = true;
    this.typing.stop();
    const stopReason = idle.stopReason ?? undefined;
    const ended = endingOf(stopReason);
    if (this.unattended) return this.settled({ ended, text: this.lastText() });
    const text = this.answerText();
    try {
      if (this.isPrivate) {
        await this.#stream.complete(this.notice(stopReason, false));
        return this.settled({ ended, text, unsent: true });
      }
      return this.settled({ ended, ...(await this.deliver(stopReason, text)) });
    } catch (error) {
      this.#context.logger.error("Could not deliver a reply", error);
      const failure = errorMessage(error);
      await this.#stream
        .complete(`⚠️ The reply could not be delivered: ${failure}`)
        .catch(() => undefined);
      return this.settled({ ended: "failed", failure, text });
    } finally {
      void this.dispose();
    }
  }

  /** The reply cannot complete, for example because the agent's process ended. */
  public fail(error: Error): FinishedReply | undefined {
    if (this.#ended) return undefined;
    this.#ended = true;
    this.typing.stop();
    void this.#stream.complete(this.failureText(error)).catch(() => undefined);
    void this.dispose();
    const text = this.unattended ? this.lastText() : this.answerText();
    const unsent = !this.unattended && this.isPrivate;
    return this.settled({ ended: "failed", failure: error.message, text, unsent });
  }

  private settled(
    end: Pick<FinishedReply, "ended" | "text"> & Partial<FinishedReply>,
  ): FinishedReply {
    const reply: FinishedReply = {
      at: new Date().toISOString(),
      failure: undefined,
      unsent: false,
      files: [],
      unattached: undefined,
      did: this.#work.steps(),
      ...end,
    };
    this.#result.resolve(reply);
    return reply;
  }

  /** Show the finished reply, with the files it attached and the images it made. */
  private async deliver(
    stopReason: string | undefined,
    answer: string,
  ): Promise<Pick<FinishedReply, "text" | "files" | "unattached">> {
    const { text, paths } = takeAttachments(answer);
    const { files, unattached } = await stageFiles(
      {
        workspace: this.#context.workspace,
        attached: paths,
        // In bot mode those are the agent's own, a command's output or not.
        generated: this.#context.botMode
          ? []
          : await this.writeImages(join(this.#directory, "generated")),
      },
      join(this.#directory, "staged"),
    );
    const warning = unattached === undefined ? "" : `⚠️ ${unattached}`;
    const words = [text, warning].filter(Boolean).join("\n\n");
    const notice = this.notice(stopReason, words.length > 0 || files.length > 0);
    const lost = await this.#stream.complete([words, notice].filter(Boolean).join("\n\n"), files);
    return {
      text,
      files: delivered(files, lost),
      unattached: [unattached, lostText(lost)].filter(Boolean).join(" ") || undefined,
    };
  }

  /** Remove the reply's files: generated images and attachments staged for the chat. */
  private async dispose(): Promise<void> {
    await rm(this.#directory, { recursive: true, force: true }).catch(() => undefined);
  }

  /** Wirebot's word on how the turn ended, under what the agent said or in its place. */
  private notice(stopReason: string | undefined, answered: boolean): string {
    const isLimit = stopReason === "max_tokens" || stopReason === "max_turn_requests";
    if (isLimit && (answered || this.isPrivate)) {
      return `(${this.#context.agentName} stopped at its limit for one turn.)`;
    }
    if (answered) return "";
    if (stopReason === "cancelled") return "Stopped.";
    if (stopReason === "refusal") return `${this.#context.agentName} declined to continue.`;
    return this.#compacted && !this.isPrivate ? "Context compacted." : "";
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
    this.#answer.set(messageId, `${this.#answer.get(messageId) ?? ""}${delta}`);
    this.publish();
  }

  private replaceText(messageId: string, content: readonly ContentBlock[]): void {
    this.#images.set(
      `message:${messageId}`,
      content.flatMap((received) => {
        const block = known(received, "type");
        return block.type === "image" ? [block] : [];
      }),
    );
    this.#answer.set(messageId, textOf(content));
    this.publish();
  }

  private think(messageId: string, text: string, append: boolean): void {
    this.#thoughts.set(messageId, append ? `${this.#thoughts.get(messageId) ?? ""}${text}` : text);
    this.publish();
  }

  /** A tool call ends the reply so far: what came before it was commentary. */
  private toolCall(update: ToolCallUpdate): void {
    const { toolCallId: id, content } = update;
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
    if (!this.#work.tools.has(id) && this.#answer.size > 0) {
      this.#lastWords = this.lastText();
      this.#commentary = previewText(this.answerText());
      this.#work.said(this.#commentary);
      this.#answer.clear();
    }
    this.#work.apply({ sessionUpdate: "tool_call_update", ...update });
    this.showWriting(update);
    this.publish();
  }

  /** In bot mode the agent is typing while it calls its tool for that, and at work while it calls any other. */
  private showWriting({ toolCallId, status }: ToolCallUpdate): void {
    const isGoing = status == null || status === "pending" || status === "in_progress";
    const isSending = this.#work.tools.get(toolCallId)?.title.includes(sendToolName) === true;
    if (!isSending || !isGoing) this.typing.stop();
    // Codex tells of a call only once it runs: the message is there by then, and would leave the sign standing.
    else if (this.#context.botMode && status === "pending") this.typing.start();
  }

  private setPlan(plan: readonly ProgressPlanStep[]): void {
    this.#plan = plan;
    this.publish();
  }

  /**
   * What the agent wrote last, of a reply nobody watches: its caller has not
   * seen the words before a tool call, so when none follow they are it. Of a
   * scheduled run it is the last message alone, as the run is told: that one
   * may be the word for having nothing to say.
   */
  private lastText(): string {
    const said = this.invocation.run === undefined ? this.answerText() : this.messages().at(-1);
    return said || this.#lastWords;
  }

  private answerText(): string {
    return this.messages().join("\n\n");
  }

  /** The reply so far, message by message. */
  private messages(): readonly string[] {
    return [...this.#answer.values()].map((text) => text.trim()).filter((text) => text.length > 0);
  }

  /** Show how far the reply is now, its text without the files it names. */
  public publish(): void {
    if (this.unattended || this.#context.botMode) return;
    const thought = [...this.#thoughts.values()].findLast((text) => text.trim().length > 0);
    const summary = this.#status ?? (thought === undefined ? undefined : lastParagraph(thought));
    const progress: ProgressSnapshot = {
      ...(summary === undefined ? {} : { summary }),
      ...(this.#commentary.length === 0 ? {} : { message: this.#commentary }),
      actions: [...this.#work.tools.values()].map(({ title }) => ({ label: title || "Working" })),
      plan: this.#plan,
      answer: previewText(this.answerText()),
    };
    this.#stream.show(progress);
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

  private failureText(error: Error): string {
    const isStopping = error instanceof BridgeError && error.code === "STOPPED";
    if (!isStopping) return `${this.#context.agentName} error: ${error.message}`;
    // A guest's work goes on nowhere.
    const goesOn = this.invocation.owner !== undefined;
    return goesOn ? `${error.message} This goes on once it runs again.` : error.message;
  }
}

function endingOf(stopReason: string | undefined): FinishedReply["ended"] {
  switch (stopReason) {
    case "cancelled":
      return "stopped";
    case "max_tokens":
    case "max_turn_requests":
      return "limit";
    case "refusal":
      return "failed";
    default:
      return undefined;
  }
}

function lastParagraph(text: string): string {
  const paragraphs = text.split(/\n\s*\n/u).map((paragraph) => paragraph.trim());
  return paragraphs.findLast((paragraph) => paragraph.length > 0) ?? text.trim();
}

export const silentStream: OutboundStream = {
  show: () => undefined,
  complete: async () => [],
};
