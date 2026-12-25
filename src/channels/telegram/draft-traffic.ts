/**
 * What the drafts of all replies share: how many a person may be sent, and the
 * places where a question is open, which draws none until it is answered. A
 * draft there would stand under the question, and some of Telegram's apps let
 * nobody write while one is on the screen.
 */
import type { TelegramPlace } from "./place.js";
import { telegramConversationKey } from "./references.js";

/** A preview of a reply in the making, as an open question treats it. */
export interface HeldPreview {
  /** Resolves once no draft of it is on its way to Telegram. */
  settled(): Promise<void>;
  /** The last question of its place is closed: show again how far the reply is. */
  resume(): void;
}

export class DraftTraffic {
  readonly #budgets = new Map<number, DraftBudget>();
  readonly #places = new Map<string, Place>();

  public budget(chatId: number): DraftBudget {
    const budget = this.#budgets.get(chatId) ?? new DraftBudget();
    this.#budgets.set(chatId, budget);
    return budget;
  }

  /** Take part in a place's drafts until the function returned is called. */
  public join(place: TelegramPlace, preview: HeldPreview): () => void {
    const [key, here] = this.at(place);
    here.previews.add(preview);
    return () => {
      here.previews.delete(preview);
      this.forgetIdle(key, here);
    };
  }

  public isHeld(place: TelegramPlace): boolean {
    return (this.#places.get(telegramConversationKey(place))?.questions ?? 0) > 0;
  }

  /** Stop a place's drafts for a question, until the function returned is called. */
  public async hold(place: TelegramPlace): Promise<() => void> {
    const [key, here] = this.at(place);
    here.questions += 1;
    await Promise.all([...here.previews].map(async (preview) => await preview.settled()));
    return () => {
      here.questions -= 1;
      if (here.questions === 0) for (const preview of here.previews) preview.resume();
      this.forgetIdle(key, here);
    };
  }

  private at(place: TelegramPlace): readonly [string, Place] {
    const key = telegramConversationKey(place);
    const here = this.#places.get(key) ?? { questions: 0, previews: new Set() };
    this.#places.set(key, here);
    return [key, here];
  }

  private forgetIdle(key: string, here: Place): void {
    if (here.questions === 0 && here.previews.size === 0) this.#places.delete(key);
  }
}

interface Place {
  questions: number;
  readonly previews: Set<HeldPreview>;
}

const mostAtOnce = 10;
const spacingMs = 300;
const refillMs = 1_100;

/**
 * Telegram takes 20 drafts in 5 seconds and 40 in 30 for one person, whichever
 * topics they are in: a reply begins lively, and goes on at about one a second.
 * That leaves a few for the last drafts of a reply, which do not wait their turn.
 */
export class DraftBudget {
  #left = mostAtOnce;
  #countedAt = 0;
  #lastAt = -spacingMs;
  #pausedUntil = 0;

  /** Milliseconds until the next draft may go; 0 for now. */
  public wait(): number {
    const now = performance.now();
    this.refill(now);
    const refilled = this.#left >= 1 ? 0 : (1 - this.#left) * refillMs;
    return Math.max(0, this.#lastAt + spacingMs - now, this.#pausedUntil - now, refilled);
  }

  public spend(): void {
    const now = performance.now();
    this.refill(now);
    this.#left -= 1;
    this.#lastAt = now;
  }

  /** Telegram asked to wait. */
  public pause(seconds: number): void {
    this.#pausedUntil = performance.now() + seconds * 1_000;
  }

  public get isPaused(): boolean {
    return performance.now() < this.#pausedUntil;
  }

  private refill(now: number): void {
    this.#left = Math.min(mostAtOnce, this.#left + (now - this.#countedAt) / refillMs);
    this.#countedAt = now;
  }
}
