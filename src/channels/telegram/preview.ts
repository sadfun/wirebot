/**
 * A reply as it is made: its preview while the agent works, then the reply
 * itself. A person's own chat shows drafts, which Telegram drops 30 seconds
 * after the last one or once a message comes; any other chat shows that the bot
 * is typing.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { type Api, GrammyError } from "grammy";
import type {
  LostFile,
  OutboundAttachment,
  OutboundStream,
  ProgressSnapshot,
} from "../../core/channel.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { formatThinkingBlock } from "../progress.js";
import type { DraftBudget, DraftTraffic, HeldPreview } from "./draft-traffic.js";
import { isPersonalChat, type TelegramPlace, telegramActivityParameters } from "./place.js";
import type { TelegramPoster } from "./poster.js";
import type { TelegramAnswering } from "./responder.js";

const draftLifeMs = 30_000;
/** Soon enough to keep a draft on the screen. */
const draftRepeatMs = 20_000;
/** Telegram shows "typing" for five seconds. */
const activityRepeatMs = 4_000;
/** The reply waits for a draft on its way, so that none comes after it; no longer than this. */
const draftTimeoutMs = 10_000;
const richTextShown = 8_000;
const plainTextShown = 4_096;

interface Draft {
  readonly heading: string;
  readonly text: string;
}

const nothingShown = { heading: "", text: "", at: -draftLifeMs };

export class TelegramReplyStream implements OutboundStream, HeldPreview {
  readonly #draftId = Math.floor(Math.random() * 2_000_000_000) + 1;
  readonly #api: Api;
  readonly #poster: TelegramPoster;
  readonly #place: TelegramPlace;
  readonly #traffic: DraftTraffic;
  readonly #budget: DraftBudget;
  readonly #logger: Logger;
  readonly #ended = new AbortController();
  #mode: "rich" | "plain" | "typing" | "none";
  #progress: ProgressSnapshot = { actions: [], plan: [] };
  /** There is more to show than was sent. */
  #stale = false;
  #isDrawing = false;
  #shown: Draft & { readonly at: number } = nothingShown;
  #inFlight: Promise<void> | undefined;
  #leave: (() => void) | undefined;
  #repeating: NodeJS.Timeout | undefined;

  public constructor({ api, poster, traffic, logger }: TelegramAnswering, place: TelegramPlace) {
    this.#api = api;
    this.#poster = poster;
    this.#place = place;
    this.#traffic = traffic;
    this.#budget = traffic.budget(place.chatId);
    this.#logger = logger;
    // Telegram takes neither drafts nor actions in a channel's direct messages.
    if (place.destination.kind === "directMessagesTopic") this.#mode = "none";
    else this.#mode = isPersonalChat(place) ? "rich" : "typing";
  }

  /** The agent need not wait for a draft, which Telegram's limits may hold back. */
  public show(progress: ProgressSnapshot): void {
    if (this.#ended.signal.aborted) return;
    this.#progress = progress;
    if (this.#leave === undefined) {
      this.#leave = this.#traffic.join(this.#place, this);
      // Telegram lets go of a draft and of "typing" by itself, however long the agent is silent.
      this.#repeating = setInterval(() => this.remind(), activityRepeatMs);
      this.#repeating.unref();
      this.remind();
    }
    this.draw();
  }

  public async complete(
    text: string,
    attachments: readonly OutboundAttachment[] = [],
  ): Promise<readonly LostFile[]> {
    await this.end();
    const post = async (): Promise<readonly LostFile[]> =>
      await this.#poster.post(this.#place, { text, attachments }, this);
    try {
      return await (attachments.length === 0
        ? post()
        : this.whileSending(attachments.length, text, post));
    } catch (error) {
      this.#logger.warn("Telegram reply could not be delivered", { error: errorMessage(error) });
      return attachments.map(({ filename }) => ({ filename }));
    }
  }

  /** End the preview, with no draft left that could reach Telegram after the reply. */
  private async end(): Promise<void> {
    this.#ended.abort();
    clearInterval(this.#repeating);
    this.#leave?.();
    this.#leave = undefined;
    await this.settled();
  }

  public async settled(): Promise<void> {
    await this.#inFlight;
  }

  public resume(): void {
    // The question took the draft's place on the screen.
    this.#shown = nothingShown;
    this.draw();
  }

  /** Whether a draft is on the person's screen: a message that is not rich leaves it there. */
  public get isStanding(): boolean {
    return this.showsDrafts && performance.now() - this.#shown.at < draftLifeMs;
  }

  /** With the preview ended, keep something in its place while the reply's files go up. */
  private async whileSending<T>(count: number, text: string, send: () => Promise<T>): Promise<T> {
    const draft = { heading: `Sending ${count === 1 ? "a file" : `${count} files`}…`, text };
    // Before the files, and not beside them: a draft that comes after the reply stands under it.
    await this.showSending(draft);
    const repeat = setInterval(
      () => void this.showSending(draft),
      this.showsDrafts ? draftRepeatMs : activityRepeatMs,
    );
    try {
      return await send();
    } finally {
      clearInterval(repeat);
    }
  }

  /**
   * A plain message is about to come with this text. Telegram's desktop app
   * takes the draft away for it only if the two begin alike.
   */
  public async becomePlain(text: string): Promise<void> {
    if (!this.isStanding || this.#budget.isPaused) return;
    this.#mode = "plain";
    await this.send({ heading: "", text: text.slice(0, plainTextShown) });
  }

  private async showSending(draft: Draft): Promise<void> {
    if (this.#traffic.isHeld(this.#place)) return;
    if (this.#mode === "typing") void this.sendActivity("upload_document");
    else if (this.showsDrafts && !this.#budget.isPaused) await this.send(draft);
  }

  private get showsDrafts(): boolean {
    return this.#mode === "rich" || this.#mode === "plain";
  }

  /** Send the newest state as often as Telegram allows, one draft after another. */
  private draw(): void {
    this.#stale = true;
    if (this.#isDrawing) return;
    this.#isDrawing = true;
    void this.drawWhileStale();
  }

  private async drawWhileStale(): Promise<void> {
    while (this.#stale && this.mayDraw()) {
      const wait = this.#budget.wait();
      if (wait > 0) {
        await pause(wait, this.#ended.signal);
        continue;
      }
      this.#stale = false;
      const { answer = "" } = this.#progress;
      const draft = { heading: formatThinkingBlock(this.#progress), text: answer };
      if (this.isShowing(draft)) continue;
      this.#inFlight = this.send(draft);
      await this.#inFlight;
    }
    this.#isDrawing = false;
  }

  private mayDraw(): boolean {
    return (
      this.showsDrafts &&
      this.#leave !== undefined &&
      !this.#ended.signal.aborted &&
      !this.#traffic.isHeld(this.#place)
    );
  }

  private isShowing(draft: Draft): boolean {
    return (
      draft.heading === this.#shown.heading &&
      draft.text === this.#shown.text &&
      performance.now() - this.#shown.at < draftRepeatMs
    );
  }

  private async send(draft: Draft): Promise<void> {
    this.#budget.spend();
    try {
      await (this.#mode === "rich" ? this.sendRich(draft) : this.sendPlain(draft));
      this.#shown = { ...draft, at: performance.now() };
    } catch (error) {
      this.#logger.debug("Telegram draft update failed", { error: errorMessage(error) });
      this.recover(error);
    }
  }

  private async sendRich({ heading, text }: Draft): Promise<void> {
    const reply = text.slice(-richTextShown);
    await this.#api.sendRichMessageDraft(
      this.#place.chatId,
      this.#draftId,
      {
        blocks: [
          { type: "thinking", text: heading },
          ...(reply.length === 0 ? [] : [{ type: "paragraph" as const, text: reply }]),
        ],
      },
      { ...telegramActivityParameters(this.#place), can_stop: true },
      draftTimeout(),
    );
  }

  private async sendPlain({ heading, text }: Draft): Promise<void> {
    await this.#api.sendMessageDraft(
      this.#place.chatId,
      this.#draftId,
      (text || heading).slice(-plainTextShown),
      { ...telegramActivityParameters(this.#place), can_stop: true },
      draftTimeout(),
    );
  }

  /** Only what Telegram will never take changes how the preview is shown; anything else passes. */
  private recover(error: unknown): void {
    if (!(error instanceof GrammyError)) return;
    if (error.error_code === 429) {
      this.#budget.pause(error.parameters.retry_after ?? 1);
      this.#stale = true;
      return;
    }
    if (error.error_code >= 500) return;
    if (this.#mode === "rich") {
      this.#mode = "plain";
      this.#stale = true;
      return;
    }
    this.#mode = "typing";
    this.remind();
  }

  /** Show that the bot is still at work. */
  private remind(): void {
    // A draft refused as the reply completes would otherwise type on after it.
    if (this.#ended.signal.aborted) return;
    if (this.#mode !== "typing") this.draw();
    else if (!this.#traffic.isHeld(this.#place)) void this.sendActivity("typing");
  }

  private async sendActivity(action: "typing" | "upload_document"): Promise<void> {
    await this.#api
      .sendChatAction(this.#place.chatId, action, telegramActivityParameters(this.#place))
      .catch(() => undefined);
  }
}

/** grammY names the type of a polyfill for it, and takes the real one. */
function draftTimeout(): Parameters<Api["sendMessageDraft"]>[4] {
  return AbortSignal.timeout(draftTimeoutMs) as Parameters<Api["sendMessageDraft"]>[4];
}

/** Wait, or stop waiting as the signal aborts. */
async function pause(ms: number, signal: AbortSignal): Promise<void> {
  await sleep(ms, undefined, { signal }).catch(() => undefined);
}
