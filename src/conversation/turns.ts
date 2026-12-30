/**
 * The turns under way, on disk: for whom and where each is, and what was sent
 * to it. One is taken off as it ends or is stopped, so those left when Wirebot
 * starts are what its last stop cut short, however it stopped, and each goes
 * on in its own session.
 */
import { z } from "zod";
import { type ProviderReference, providerReferenceSchema } from "../core/channel.js";
import { JsonStore } from "../shared/json-store.js";
import type { Logger } from "../shared/logger.js";

const turnSchema = z.strictObject({
  /** `turnOf` the person, the run's id, or one of its own. */
  key: z.string().min(1),
  chat: z.string().min(1),
  connector: z.string().min(1),
  owner: providerReferenceSchema,
  /** Where in the chat the bot writes. */
  target: providerReferenceSchema,
  /** Whom it was with, and alone goes on with it. */
  agent: z.string().min(1),
  /** The scheduled run whose turn it is, and its session, which may not be the chat's. */
  run: z
    .strictObject({
      id: z.string().min(1),
      name: z.string(),
      apart: z.boolean(),
      agent: z.string().min(1),
      sessionId: z.string().min(1),
    })
    .optional(),
  /** What was sent to it: its agent may not have it all. */
  words: z.array(z.string()),
  /** How many restarts in a row have cut it short. */
  restarts: z.number().int().nonnegative(),
});

export type Turn = Readonly<z.infer<typeof turnSchema>>;

const storedSchema = z.strictObject({
  version: z.literal(1),
  turns: z.array(turnSchema),
});
type Stored = z.infer<typeof storedSchema>;

/** A turn that restarts cut short more often in a row is left: it may be what stops Wirebot. */
const restartLimit = 3;

const goOn =
  "[Wirebot] Wirebot restarted and cut your turn short: go on where you left off. A command or other action you had started may have finished or may still be running, so before you repeat one that changes state, confirm that it did not. If you were done already, only give your last message again. This is what you were sent for that turn, some of which may not have reached you:";

/**
 * A person has one turn at a time with an agent in a chat. Another's there, or
 * one with another agent, before this one goes on, is a turn beside it.
 */
export function turnOf(owner: ProviderReference, chat: string, agent: string): string {
  return `${chat} ${owner.id} ${agent}`;
}

/** What a turn that a restart cut short is sent, to go on. */
export function goOnText({ words }: Turn): string {
  return [goOn, ...words].join("\n\n");
}

export class Turns extends JsonStore<Stored> {
  readonly #logger: Logger;
  /** Those the last stop cut short, until each is taken to go on. */
  readonly #cutShort = new Map<string, Turn>();

  public constructor(path: string, logger: Logger) {
    super(path, storedSchema, { version: 1, turns: [] }, logger, "Ignoring invalid turns");
    this.#logger = logger;
  }

  public override async load(): Promise<void> {
    await super.load();
    for (const turn of this.state.turns) {
      if (turn.restarts < restartLimit) {
        this.#cutShort.set(turn.key, turn);
      } else {
        this.#logger.warn("Left a turn alone that restarts kept cutting short", {
          chat: turn.chat,
        });
      }
    }
    await this.put([...this.#cutShort.values()]);
  }

  /**
   * A messenger is up, so what was cut short there can go on, but for people
   * who may not use Wirebot any more. This counts as a restart, as a start
   * that failed does not. A turn that was sent something since is another one,
   * and stays.
   */
  public async resume(
    connector: string,
    isAllowed: (person: ProviderReference) => Promise<boolean>,
  ): Promise<void> {
    const ours = [...this.#cutShort.values()].filter((turn) => turn.connector === connector);
    if (ours.length === 0) return;
    const allowed = await Promise.all(ours.map(async ({ owner }) => await isAllowed(owner)));
    const left = new Set(ours.filter((_turn, index) => allowed[index] !== true));
    for (const { key } of left) this.#cutShort.delete(key);
    const turns = this.state.turns.filter((turn) => !left.has(turn));
    await this.put(
      turns.map((turn) =>
        turn.connector === connector && this.#cutShort.get(turn.key) === turn
          ? { ...turn, restarts: turn.restarts + 1 }
          : turn,
      ),
    );
  }

  /** Take a turn that was cut short, to go on with it. */
  public take(key: string): Turn | undefined {
    const turn = this.#cutShort.get(key);
    this.#cutShort.delete(key);
    return turn;
  }

  /** Take all that are left of a messenger's. */
  public takeAll(connector: string): readonly Turn[] {
    const turns = [...this.#cutShort.values()].filter((turn) => turn.connector === connector);
    for (const { key } of turns) this.#cutShort.delete(key);
    return turns;
  }

  public has(key: string): boolean {
    return this.state.turns.some((turn) => turn.key === key);
  }

  /** Words are on their way to a turn, which begins with them or takes them in; resolves once that is on disk. */
  public async sent(turn: Omit<Turn, "words" | "restarts">, words: string): Promise<void> {
    const others = this.state.turns.filter(({ key }) => key !== turn.key);
    const before = this.state.turns.find(({ key }) => key === turn.key);
    // Told to go on, it is told all it had been sent.
    const isTold = before !== undefined && words.startsWith(goOn);
    await this.put([
      ...others,
      {
        ...turn,
        words: isTold ? before.words : [...(before?.words ?? []), words],
        restarts: before?.restarts ?? 0,
      },
    ]);
  }

  /** A turn has ended. One that was cut short and has not gone on yet still does: a message came before it. */
  public async end(key: string): Promise<void> {
    await this.drop((turn) => turn.key === key);
  }

  /** Someone stopped all turns of a chat; false when there were none. */
  public async endIn(chat: string): Promise<boolean> {
    for (const [key, turn] of this.#cutShort) if (turn.chat === chat) this.#cutShort.delete(key);
    return await this.drop((turn) => turn.chat === chat);
  }

  private async drop(isOver: (turn: Turn) => boolean): Promise<boolean> {
    const left = this.state.turns.filter((turn) => !isOver(turn));
    if (left.length === this.state.turns.length) return false;
    await this.put(left);
    return true;
  }

  private async put(turns: Stored["turns"]): Promise<void> {
    await this.persist({ version: 1, turns });
  }
}
