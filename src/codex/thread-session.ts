import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  channelTraits,
  type MessageResponder,
  type OutboundAttachment,
  type OutboundStream,
  type ProgressAction,
  type ProgressPlanStep,
  type ProgressSnapshot,
  type ProviderReference,
  sameReference,
} from "../core/channel.js";
import type { MessagePhase } from "../generated/codex/MessagePhase.js";
import type { RequestId } from "../generated/codex/RequestId.js";
import type { ServerNotification } from "../generated/codex/ServerNotification.js";
import type { CodexErrorInfo } from "../generated/codex/v2/CodexErrorInfo.js";
import type { ThreadItem } from "../generated/codex/v2/ThreadItem.js";
import type { Turn } from "../generated/codex/v2/Turn.js";
import type { TurnInterruptResponse } from "../generated/codex/v2/TurnInterruptResponse.js";
import { type Deferred, deferred } from "../shared/async.js";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import {
  generatedFilePaths,
  resolveOutboundAttachments,
  unavailableAttachmentsWarning,
} from "./output-files.js";
import {
  type AgentMessageText,
  fileChangeActions,
  finalTextFromMessages,
  finalTextFromTurn,
  progressActions,
} from "./progress.js";
import type { CodexAppServer } from "./rpc.js";
import type { CodexInvocationContext } from "./service.js";

/**
 * How a turn came to exist, which decides how its output is delivered:
 * `user` turns answer a chat message, `scheduled` turns run silently and hand
 * their result to the caller, and `server` turns were started by Codex itself
 * (mailbox follow-ups, reviews) and are rendered as fresh chat messages.
 */
type TurnOrigin = "user" | "scheduled" | "server";

export interface TurnPresentation {
  readonly origin: TurnOrigin;
  readonly stream: OutboundStream;
  readonly responder: MessageResponder | undefined;
  readonly invocation: CodexInvocationContext;
  readonly conversationKey: string;
  readonly connector: string;
}

/** Terminal state of one turn, with its deliverable output resolved. */
export interface FinalizedTurn {
  readonly turn: Turn;
  /** Final assistant text before delivery fallbacks and warnings. */
  readonly finalText: string;
  readonly attachments: readonly OutboundAttachment[];
  readonly unavailableAttachments: readonly string[];
  dispose(): Promise<void>;
}

/**
 * A turn/start request that is in flight. Codex announces the new turn either
 * through the RPC response or through `turn/started`, in whichever order the
 * streams interleave, so the presentation is parked here until the first
 * announcement claims it.
 */
interface PendingTurnStart {
  claim(turnId: string): TurnView;
  waitForClaim(): Promise<TurnView>;
  /** Withdraw an unclaimed start; returns the view if it was claimed anyway. */
  cancel(): TurnView | undefined;
}

export interface TurnView extends TurnPresentation {
  readonly turnId: string;
  readonly terminal: Deferred<FinalizedTurn>;
  /** Follows the latest message steered into the turn. */
  invocation: CodexInvocationContext;
  readonly phases: Map<string, MessagePhase | null>;
  /** Non-commentary messages by item id, in the order they first produced text. */
  readonly answers: Map<string, AgentMessageText>;
  /** Messages still streaming; steering cancels a response, so these may never complete. */
  readonly openAnswers: Set<string>;
  /** Messages cancelled mid-stream, whose late deltas must not bring them back. */
  readonly cutOffAnswers: Set<string>;
  answerStreamed: boolean;
  withheld: boolean;
  readonly actions: Map<string, readonly ProgressAction[]>;
  readonly reasoning: Map<string, string[]>;
  readonly generatedPaths: string[];
  /** Flattened view of `actions`, rebuilt on item events so per-delta publishes stay cheap. */
  actionsFlat: readonly ProgressAction[];
  plan: readonly ProgressPlanStep[];
  statusSummary: string | undefined;
  progressMessage: string;
  interrupting: Promise<void> | undefined;
}

export interface ThreadSessionContext {
  readonly rpc: Pick<CodexAppServer, "request">;
  readonly logger: Logger;
  readonly workspace: string;
  readonly generatedImagesDirectory: string;
  readonly outboundDirectory: string;
}

interface ParkedTurnStart {
  readonly presentation: TurnPresentation;
  readonly claimed: Deferred<TurnView>;
  view: TurnView | undefined;
}

/**
 * Renders one Codex thread's notification stream.
 *
 * The app-server owns the conversation: turns start (ours or Codex's own),
 * emit item events, and complete, all announced through notifications. This
 * class is a projection of that stream onto chat messages — one view per
 * turn, each delivering its own final message — plus the interrupt and
 * approval bookkeeping that must be answered per turn.
 */
export class ThreadSession {
  readonly #context: ThreadSessionContext;
  readonly #views = new Map<string, TurnView>();
  readonly #parkedStarts: ParkedTurnStart[] = [];
  readonly #serverRequests = new Map<string, AbortController>();
  readonly threadId: string;
  #conversationKey: string;
  #connector: string;
  #defaultResponder: MessageResponder | undefined;
  #defaultInvocation: CodexInvocationContext = {};
  #stopRequested = false;

  public constructor(
    threadId: string,
    conversationKey: string,
    connector: string,
    context: ThreadSessionContext,
  ) {
    this.threadId = threadId;
    this.#conversationKey = conversationKey;
    this.#connector = connector;
    this.#context = context;
  }

  public get busy(): boolean {
    return this.#views.size > 0 || this.#parkedStarts.length > 0;
  }

  /** Latest chat presenter; server-initiated turns are rendered through it. */
  public adoptPresenter(
    conversationKey: string,
    connector: string,
    responder: MessageResponder | undefined,
    invocation: CodexInvocationContext,
  ): void {
    this.#conversationKey = conversationKey;
    this.#connector = connector;
    if (responder !== undefined) this.#defaultResponder = responder;
    this.#defaultInvocation = invocation;
  }

  /**
   * Park a presentation for a turn Wirebot is about to start. Starting new work
   * supersedes an earlier stop request.
   */
  public expectTurn(presentation: TurnPresentation): PendingTurnStart {
    this.#stopRequested = false;
    const claimed = deferred<TurnView>();
    // Most turn/start callers claim directly from the RPC response rather
    // than awaiting the notification-driven promise.
    void claimed.promise.catch(() => undefined);
    const parked: ParkedTurnStart = { presentation, claimed, view: undefined };
    this.#parkedStarts.push(parked);
    return {
      claim: (turnId: string) => this.claimParked(parked, turnId),
      waitForClaim: async () => await claimed.promise,
      cancel: () => {
        const index = this.#parkedStarts.indexOf(parked);
        if (index !== -1) this.#parkedStarts.splice(index, 1);
        return parked.view;
      },
    };
  }

  public view(turnId: string): TurnView | undefined {
    return this.#views.get(turnId);
  }

  /** The only running turn, when it answers this owner and has not been told to stop. */
  public steerableView(owner: ProviderReference): TurnView | undefined {
    if (this.#stopRequested || this.#parkedStarts.length > 0 || this.#views.size !== 1) {
      return undefined;
    }
    const [view] = this.#views.values();
    if (view?.origin !== "user" || view.interrupting !== undefined) return undefined;
    const turnOwner = view.invocation.owner;
    return turnOwner !== undefined && sameReference(turnOwner, owner) ? view : undefined;
  }

  /** Fallback presenter for approvals on turns Wirebot did not start. */
  public defaultResponder(): MessageResponder | undefined {
    return this.#defaultResponder;
  }

  /**
   * Interrupt every running turn and keep interrupting successors until new
   * work is started. Interrupts are requests, not guarantees: the definitive
   * outcome is each turn's `turn/completed` notification, so RPC failures
   * (for example a successor Codex already swapped in) are only logged.
   */
  public async interruptRunning(): Promise<boolean> {
    const views = [...this.#views.values()];
    if (views.length === 0 && this.#parkedStarts.length === 0) return false;
    this.#stopRequested = true;
    await Promise.all(views.map(async (view) => await this.interruptTurn(view)));
    return true;
  }

  public async interruptMatching(predicate: (view: TurnView) => boolean): Promise<void> {
    const views = [...this.#views.values()].filter(predicate);
    await Promise.all(views.map(async (view) => await this.interruptTurn(view)));
  }

  public interruptTurn(view: TurnView): Promise<void> {
    view.interrupting ??= this.#context.rpc
      .request<TurnInterruptResponse>({
        method: "turn/interrupt",
        params: { threadId: this.threadId, turnId: view.turnId },
      })
      .then(
        () => undefined,
        (error: unknown) => {
          view.interrupting = undefined;
          this.#context.logger.warn("Codex turn interrupt was not accepted", {
            threadId: this.threadId,
            turnId: view.turnId,
            error: errorMessage(error),
          });
        },
      );
    return view.interrupting;
  }

  /** Track a server→client request so `serverRequest/resolved` can cancel it. */
  public beginServerRequest(requestId: RequestId): AbortSignal {
    const controller = new AbortController();
    this.#serverRequests.set(String(requestId), controller);
    return controller.signal;
  }

  public endServerRequest(requestId: RequestId): void {
    this.#serverRequests.delete(String(requestId));
  }

  /** The app-server closes every open turn when it exits. */
  public fail(error: Error): void {
    for (const controller of this.#serverRequests.values()) controller.abort();
    this.#serverRequests.clear();
    for (const parked of this.#parkedStarts) parked.claimed.reject(error);
    this.#parkedStarts.length = 0;
    for (const view of [...this.#views.values()]) {
      this.#views.delete(view.turnId);
      if (view.origin !== "scheduled") {
        void view.stream.fail(errorMessage(error)).catch(() => undefined);
      }
      view.terminal.reject(error);
    }
  }

  public handleNotification(notification: ServerNotification): void {
    switch (notification.method) {
      case "turn/started":
        this.handleTurnStarted(notification.params.turn);
        return;
      case "turn/completed":
        this.handleTurnCompleted(notification.params.turn);
        return;
      case "item/started":
        this.handleItem(notification.params.turnId, notification.params.item, "started");
        return;
      case "item/completed":
        this.handleItem(notification.params.turnId, notification.params.item, "completed");
        return;
      case "item/agentMessage/delta": {
        const view = this.#views.get(notification.params.turnId);
        if (view === undefined || view.withheld) return;
        const { itemId, delta } = notification.params;
        const phase = view.phases.get(itemId) ?? null;
        if (phase === "commentary") {
          view.progressMessage += delta;
          this.publishProgress(view);
        } else if (!view.cutOffAnswers.has(itemId)) {
          const answer = view.answers.get(itemId);
          view.answers.set(itemId, { phase, text: (answer?.text ?? "") + delta });
          view.openAnswers.add(itemId);
          view.stream.appendFinal(
            answer === undefined && view.answerStreamed ? `\n\n${delta}` : delta,
          );
          view.answerStreamed = true;
        }
        return;
      }
      case "item/reasoning/summaryTextDelta": {
        const view = this.#views.get(notification.params.turnId);
        if (view === undefined) return;
        let summaries = view.reasoning.get(notification.params.itemId);
        if (summaries === undefined) {
          summaries = [];
          view.reasoning.set(notification.params.itemId, summaries);
        }
        summaries[notification.params.summaryIndex] =
          `${summaries[notification.params.summaryIndex] ?? ""}${notification.params.delta}`;
        this.publishProgress(view);
        return;
      }
      case "item/fileChange/patchUpdated": {
        const view = this.#views.get(notification.params.turnId);
        if (view === undefined) return;
        setItemActions(
          view,
          notification.params.itemId,
          fileChangeActions(notification.params.changes, false),
        );
        this.publishProgress(view);
        return;
      }
      case "turn/plan/updated": {
        const view = this.#views.get(notification.params.turnId);
        if (view === undefined) return;
        view.plan = notification.params.plan;
        this.publishProgress(view);
        return;
      }
      case "serverRequest/resolved":
        this.#serverRequests.get(String(notification.params.requestId))?.abort();
        this.endServerRequest(notification.params.requestId);
        return;
      default:
        return;
    }
  }

  private handleTurnStarted(turn: Turn): void {
    if (this.#views.has(turn.id)) return;
    const parked = this.#parkedStarts[0];
    if (parked === undefined) {
      this.bindView(turn.id, this.serverPresentation());
    } else {
      this.claimParked(parked, turn.id);
    }
  }

  private handleTurnCompleted(turn: Turn): void {
    const view = this.#views.get(turn.id);
    if (view === undefined) return;
    this.#views.delete(turn.id);
    void this.finalize(view, turn);
  }

  private claimParked(parked: ParkedTurnStart, turnId: string): TurnView {
    if (parked.view !== undefined) {
      if (parked.view.turnId === turnId) return parked.view;
      // The parked stream was claimed by an interleaving turn; render the
      // newly announced turn through a fresh stream instead of losing it.
      return this.bindView(turnId, this.serverPresentation(parked.presentation));
    }
    const index = this.#parkedStarts.indexOf(parked);
    if (index !== -1) this.#parkedStarts.splice(index, 1);
    parked.view = this.bindView(turnId, parked.presentation);
    parked.claimed.resolve(parked.view);
    return parked.view;
  }

  private serverPresentation(base?: TurnPresentation): TurnPresentation {
    const responder = base?.responder ?? this.#defaultResponder;
    const stream = responder?.createStream() ?? silentStream;
    void stream.start({ summary: "Thinking…", actions: [], plan: [] }).catch((error: unknown) => {
      this.#context.logger.warn("Could not open a stream for a Codex-initiated turn", {
        threadId: this.threadId,
        error: errorMessage(error),
      });
    });
    return {
      origin: "server",
      stream,
      responder,
      invocation: base?.invocation ?? this.#defaultInvocation,
      conversationKey: base?.conversationKey ?? this.#conversationKey,
      connector: base?.connector ?? this.#connector,
    };
  }

  private bindView(turnId: string, presentation: TurnPresentation): TurnView {
    const view: TurnView = {
      ...presentation,
      turnId,
      terminal: deferred<FinalizedTurn>(),
      phases: new Map(),
      answers: new Map(),
      openAnswers: new Set(),
      cutOffAnswers: new Set(),
      answerStreamed: false,
      withheld: false,
      actions: new Map(),
      reasoning: new Map(),
      generatedPaths: [],
      actionsFlat: [],
      plan: [],
      statusSummary: undefined,
      progressMessage: "",
      interrupting: undefined,
    };
    // Codex-initiated turns may have no awaiter; their outcome is the chat.
    void view.terminal.promise.catch(() => undefined);
    this.#views.set(turnId, view);
    // A stop requested while the start was in flight applies to this turn.
    if (this.#stopRequested) void this.interruptTurn(view);
    return view;
  }

  private handleItem(turnId: string, item: ThreadItem, lifecycle: "started" | "completed"): void {
    const view = this.#views.get(turnId);
    if (view === undefined) return;
    if (item.type === "contextCompaction") {
      view.statusSummary =
        lifecycle === "started" ? "Compacting context…" : "Context compacted, continuing…";
    } else if (lifecycle === "started" && view.statusSummary !== undefined) {
      view.statusSummary = undefined;
    }
    if (item.type === "agentMessage") {
      if (withholdMessage(item)) {
        view.withheld = true;
        view.progressMessage = "";
        view.answers.clear();
        view.stream.clearFinal?.();
        this.publishProgress(view);
      }
      if (view.withheld) return;
      if (lifecycle === "started") {
        // A newer message means the response streaming the open answers was cancelled.
        dropOpenAnswers(view);
        view.openAnswers.add(item.id);
      } else {
        view.openAnswers.delete(item.id);
      }
      view.phases.set(item.id, item.phase);
      if (item.phase === "commentary") {
        view.progressMessage = item.text;
      } else if (item.text.length > 0) {
        view.answers.set(item.id, { phase: item.phase, text: item.text });
      }
    }
    if (item.type === "reasoning") {
      view.reasoning.set(item.id, [...item.summary]);
    }
    if (
      item.type === "imageGeneration" &&
      item.savedPath !== undefined &&
      !view.generatedPaths.includes(item.savedPath)
    ) {
      view.generatedPaths.push(item.savedPath);
    }
    const actions = progressActions(item);
    if (actions.length > 0) setItemActions(view, item.id, actions);
    this.publishProgress(view);
  }

  private publishProgress(view: TurnView): void {
    // Scheduled turns render nowhere; skip snapshot assembly entirely.
    if (view.stream === silentStream) return;
    const summary = view.statusSummary ?? latestReasoningSummary(view.reasoning);
    const progress: ProgressSnapshot = {
      ...(summary === undefined ? {} : { summary }),
      ...(view.progressMessage.trim().length === 0 ? {} : { message: view.progressMessage }),
      actions: view.actionsFlat,
      plan: view.plan,
    };
    view.stream.setProgress(progress);
  }

  private async finalize(view: TurnView, turn: Turn): Promise<void> {
    try {
      if (turn.status === "failed") {
        const message = turn.error?.message ?? "Codex turn failed";
        const hint = failureHint(turn.error?.codexErrorInfo, view.connector);
        if (view.origin !== "scheduled") {
          await view.stream.fail(hint === undefined ? message : `${message}\n\n${hint}`);
        }
        view.terminal.resolve({
          turn,
          finalText: "",
          attachments: [],
          unavailableAttachments: [],
          dispose: async () => undefined,
        });
        return;
      }
      // A recovered answer may override previously accumulated text, including file links.
      if (view.withheld || turn.items.some(withholdMessage)) {
        if (!view.withheld) view.stream.clearFinal?.();
        const finalText = "Codex withheld this response.";
        if (view.origin !== "scheduled") await view.stream.complete(finalText, []);
        view.terminal.resolve({
          turn,
          finalText,
          attachments: [],
          unavailableAttachments: [],
          dispose: async () => undefined,
        });
        return;
      }
      // turn/completed carries only a summary of the items, without partial answers.
      // Scheduled turns keep to it: their terminal answer alone is the schema-bound JSON.
      const answers = finalTextFromMessages([...view.answers.values()]);
      const finalText =
        view.origin === "scheduled"
          ? finalTextFromTurn(turn) || answers
          : answers || finalTextFromTurn(turn);
      const stagingDirectory = join(this.#context.outboundDirectory, crypto.randomUUID());
      const resolution = await resolveOutboundAttachments(
        this.#context.workspace,
        this.#context.generatedImagesDirectory,
        stagingDirectory,
        finalText,
        [...view.generatedPaths, ...generatedFilePaths(turn.items)],
      );
      let disposed = false;
      const dispose = async (): Promise<void> => {
        if (disposed) return;
        disposed = true;
        await rm(stagingDirectory, { recursive: true, force: true }).catch(() => undefined);
      };
      if (view.origin !== "scheduled") {
        await view.stream.complete(
          deliveryText(turn, finalText, resolution.unavailable),
          resolution.attachments,
        );
        await dispose();
      }
      view.terminal.resolve({
        turn,
        finalText,
        attachments: resolution.attachments,
        unavailableAttachments: resolution.unavailable,
        dispose,
      });
    } catch (error) {
      this.#context.logger.error("Could not deliver a completed Codex turn", error, {
        threadId: this.threadId,
        turnId: view.turnId,
      });
      if (view.origin !== "scheduled") {
        void view.stream.fail(errorMessage(error)).catch(() => undefined);
      }
      view.terminal.reject(error);
    }
  }
}

function withholdMessage(item: ThreadItem): boolean {
  if (item.type !== "agentMessage" || !item.moderation) return false;
  const { display, moderated } = item.moderation;
  return display ? display.mode !== "show" : moderated;
}

/** Forget messages whose response was cancelled, including any deltas still on their way. */
export function dropOpenAnswers(view: TurnView): void {
  for (const id of view.openAnswers) {
    view.answers.delete(id);
    view.cutOffAnswers.add(id);
  }
  view.openAnswers.clear();
}

/** What the user can do about a failure, for the errors Wirebot's own commands can fix. */
function failureHint(
  info: CodexErrorInfo | null | undefined,
  connector: string,
): string | undefined {
  const { commandText } = channelTraits(connector);
  switch (info) {
    case "modelNotFound":
      return `Choose another model with ${commandText("config")}.`;
    case "flexUnavailable":
      return `Change the service tier with ${commandText("config")}.`;
    case "contextWindowExceeded":
      return `Free up space with ${commandText("compact")}, or start over with ${commandText("new")}.`;
    case "tooManyDenials":
      return `Review the approval and sandbox settings with ${commandText("config")}.`;
    case "apiKeySpendLimitExceeded":
      return "Check the spending limit for this API key.";
    case "projectSpendLimitExceeded":
      return "Ask your project administrator to check the project spending limit.";
    case "organizationSpendLimitExceeded":
      return "Ask your organization administrator to check the organization spending limit.";
    case "unauthorized":
      return `Sign in again with ${commandText("login")}.`;
    default:
      return undefined;
  }
}

function setItemActions(view: TurnView, itemId: string, actions: readonly ProgressAction[]): void {
  view.actions.set(itemId, actions);
  view.actionsFlat = Array.from(view.actions.values()).flat();
}

/** Newest non-empty reasoning summary, scanning backwards without materializing all of them. */
function latestReasoningSummary(reasoning: ReadonlyMap<string, string[]>): string | undefined {
  const entries = [...reasoning.values()];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const summaries = entries[index] ?? [];
    for (let summaryIndex = summaries.length - 1; summaryIndex >= 0; summaryIndex -= 1) {
      const value = summaries[summaryIndex];
      if (value !== undefined && value.trim().length > 0) return value;
    }
  }
  return undefined;
}

function deliveryText(
  turn: Turn,
  finalText: string,
  unavailableAttachments: readonly string[],
): string {
  if (turn.status === "interrupted" && finalText.length === 0) return "Stopped.";
  const text = unavailableAttachmentsWarning(finalText, unavailableAttachments);
  if (text.length > 0) return text;
  if (turn.items.some((item) => item.type === "contextCompaction")) {
    return "Context compacted.";
  }
  return "";
}

export const silentStream: OutboundStream = {
  start: async () => undefined,
  setProgress: () => undefined,
  appendFinal: () => undefined,
  complete: async () => undefined,
  fail: async () => undefined,
};
