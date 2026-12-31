/**
 * The turns under way: for whom and where each is, and what was sent to it.
 * One is taken off as it ends or is stopped, so those left when Wirebot starts
 * are what its last stop cut short, however it stopped, and each goes on in
 * its own session.
 */
import type { ProviderReference } from "../core/channel.js";
import type { Database } from "../storage/database.js";
import type { SessionRef } from "./session.js";

export interface Turn {
  /** `turnOf` the person, the run's id, or one of its own. */
  readonly key: string;
  readonly chat: string;
  readonly connector: string;
  readonly owner: ProviderReference;
  /** Where in the chat the bot writes. */
  readonly target: ProviderReference;
  /** Whom it was with, and alone goes on with it. */
  readonly agent: string;
  /** The scheduled run whose turn it is, and its session, which may not be the chat's. */
  readonly run?: (SessionRef & { id: string; name: string; apart: boolean }) | undefined;
  /** What was sent to it: its agent may not have it all. */
  readonly words: readonly string[];
  /** How many restarts in a row have cut it short. */
  readonly restarts: number;
}

/** One that the last stop cut short. */
export interface CutShortTurn extends Turn {
  readonly id: number;
}

/** A turn that restarts cut short this often in a row does not go on: it may be what stops Wirebot. */
export const restartLimit = 3;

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

/**
 * A turn is `working` until a stop of Wirebot leaves it `cut short`, and again
 * from the words that have it go on. Messages that come before those begin a
 * turn beside it, whose end is not its own.
 */
export class Turns {
  readonly #database: Database;

  /** As Wirebot starts: what is there, its last stop cut short. */
  public constructor(database: Database) {
    this.#database = database;
    database.run("update turns set state = 'cut short'");
  }

  /** Those that were cut short and wait to go on. */
  public get cutShort(): readonly CutShortTurn[] {
    return this.#database.documents(
      "select json_set(turn, '$.id', id) from turns where state = 'cut short' order by id",
    );
  }

  /**
   * Set about going on with a turn: false when it was stopped since. Only this
   * counts as a restart, as a start that failed does not.
   */
  public take({ id }: CutShortTurn): boolean {
    return this.#database.run(
      `update turns set turn = json_set(turn, '$.restarts', (turn ->> 'restarts') + 1)
       where id = $id`,
      { id },
    );
  }

  /** The words that have a turn go on are on their way: they are all it had been sent. False when it was stopped. */
  public goesOn({ id }: CutShortTurn): boolean {
    return this.#database.run("update turns set state = 'working' where id = $id", { id });
  }

  /** Give up a turn that was to go on. */
  public giveUp({ id }: CutShortTurn): void {
    this.#database.run("delete from turns where id = $id", { id });
  }

  public has(key: string): boolean {
    return this.#database.get("select 1 from turns where key = $key", { key }) !== undefined;
  }

  /** Words are on their way to a turn, which begins with them or takes them in. */
  public sent(turn: Omit<Turn, "words" | "restarts">, words: string): void {
    const takesIn = `update turns set turn = json_insert(turn, '$.words[#]', $words)
      where id = (select max(id) from turns where key = $key and state = 'working')`;
    if (this.#database.run(takesIn, { key: turn.key, words })) return;
    const begun: Turn = { ...turn, words: [words], restarts: 0 };
    this.#database.run("insert into turns (turn, state) values ($turn, 'working')", {
      turn: JSON.stringify(begun),
    });
  }

  /** A turn has ended. One that was cut short and has not gone on yet still does: a message came before it. */
  public end(key: string): void {
    this.#database.run("delete from turns where key = $key and state = 'working'", { key });
  }

  /** Someone stopped all turns of a chat; false when there were none. */
  public endIn(chat: string): boolean {
    return this.#database.run("delete from turns where chat = $chat", { chat });
  }
}
