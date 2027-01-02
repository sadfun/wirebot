/**
 * The turns under way: for whom and where each is, and what was sent to it.
 * One is taken off as it ends or is stopped, so those left when Wirebot starts
 * are what its last stop cut short, however it stopped, and each goes on in
 * its own session.
 */
import type { ProviderReference } from "../core/channel.js";
import type { Database } from "../storage/database.js";
import type { ScheduledRunName } from "./invocation.js";
import type { Message } from "./prompt.js";
import type { SessionRef } from "./session.js";

/** A scheduled run and the session it works in, which may not be its chat's. */
export type RunSession = ScheduledRunName & SessionRef;

export interface Turn {
  /** `turnOf` the person, the run's id, or one of its own. */
  readonly key: string;
  readonly chat: string;
  readonly connector: string;
  readonly owner: ProviderReference;
  /** Whom it was with, and alone goes on with it. */
  readonly agent: string;
  /** The scheduled run whose turn it is. */
  readonly run?: RunSession | undefined;
  /**
   * It is no turn yet, but a person's message on its way, which begins one or joins it: whoever is
   * to send it takes it back when it is stopped.
   */
  readonly message?: Message | undefined;
  /** What was sent to it: its agent may not have it all. */
  readonly words: readonly string[];
  /** How many restarts in a row have cut it short. */
  readonly restarts: number;
}

/** What is known of a turn before anything is sent to it. */
export type NewTurn = Omit<Turn, "words" | "restarts">;

/** One that is still to go to its agent: the last stop cut it short, or others work there first. */
export interface WaitingTurn extends Turn {
  readonly id: number;
}

/** A turn that restarts cut short this often in a row does not go on: it may be what stops Wirebot. */
export const restartLimit = 3;

/** Why such a one, a task's or a scheduled run's, did not get to its end. */
export const cutByRestart = "Wirebot restarted before it was done.";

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
 * A turn, be it one that waits, and not a message on its way. One that the last
 * stop left (`isLeft`) is on its way again once it is taken up.
 */
const isBegun = "(state = 'working' or turn ->> 'message' is null or turn ->> 'isLeft')";

/**
 * A turn is `waiting` until its words are on their way to its agent, and then
 * `working`: one row from the first to the last, so that their order is that in
 * which they came. A stop of Wirebot has it wait again, for the words that have
 * it go on. Messages that come before those begin a turn beside it, whose end is
 * not its own.
 */
export class Turns {
  readonly #database: Database;
  /** Those that the last stop of Wirebot cut short, and the messages that waited as it came. */
  public readonly cutShort: readonly WaitingTurn[];

  public constructor(database: Database) {
    this.#database = database;
    database.run("update turns set state = 'waiting', turn = json_set(turn, '$.isLeft', true)");
    this.cutShort = database.documents("select json_set(turn, '$.id', id) from turns order by id");
  }

  /**
   * Set about going on with a turn: false when it was stopped since. Only this
   * counts as a restart, as a start that failed does not.
   */
  public take({ id }: WaitingTurn): boolean {
    return this.#database.run(
      `update turns set turn = json_set(
         json_remove(turn, '$.isLeft'), '$.restarts', (turn ->> 'restarts') + 1
       ) where id = $id`,
      { id },
    );
  }

  /** The words of a waiting turn are on their way, as one that may be another person's by now: a task's is. False when it was stopped. */
  public goesOn({ id }: WaitingTurn, turn: NewTurn): boolean {
    return this.#database.run(
      "update turns set turn = json_patch(turn, $turn), state = 'working' where id = $id",
      { id, turn: JSON.stringify(turn) },
    );
  }

  /** Give up a turn while it waits. */
  public giveUp({ id }: WaitingTurn): void {
    this.#database.run("delete from turns where id = $id and state = 'waiting'", { id });
  }

  /**
   * Whether a person has a turn in a chat, or anyone when none is named, be it one
   * that waits, with whichever agent. A scheduled run's is not theirs.
   */
  public has(chat: string, person?: ProviderReference): boolean {
    const theirs = `select 1 from turns
      where chat = $chat and turn ->> '$.owner.id' = coalesce($id, turn ->> '$.owner.id')
        and turn ->> 'run' is null and ${isBegun}`;
    return this.#database.get(theirs, { chat, id: person?.id ?? null }) !== undefined;
  }

  /** Whether a chat has a turn or a message on record, but for those of its scheduled runs apart. */
  public hasAny(chat: string): boolean {
    const any = `select 1 from turns
      where chat = $chat and coalesce(turn ->> '$.run.apart', 0) = 0`;
    return this.#database.get(any, { chat }) !== undefined;
  }

  /** Put a turn on record ahead of its words' going out: a restart then sends them, and a stop takes them back. */
  public wait(turn: NewTurn, ...words: readonly string[]): WaitingTurn {
    const waiting: Turn = { ...turn, words, restarts: 0 };
    const [added] = this.#database.documents<number>(
      "insert into turns (turn, state) values ($turn, 'waiting') returning id",
      { turn: JSON.stringify(waiting) },
    );
    return { ...waiting, id: added as number };
  }

  /** Words are on their way to a turn, which begins with them or takes them in. The message they are has `waited` for that. */
  public sent(turn: NewTurn, words: string, waited?: WaitingTurn): void {
    const takesIn = `update turns set turn = json_insert(turn, '$.words[#]', $words)
      where id = (select max(id) from turns where key = $key and state = 'working')`;
    if (this.#database.run(takesIn, { key: turn.key, words })) {
      if (waited !== undefined) this.giveUp(waited);
      return;
    }
    const begun: Turn = { ...turn, words: [words], restarts: 0 };
    this.#database.run(
      `insert into turns (id, turn, state) values ($id, $turn, 'working')
       on conflict do update set turn = $turn, state = 'working'`,
      { id: waited?.id ?? null, turn: JSON.stringify(begun) },
    );
  }

  /** A turn has ended; false when it had before. One that waits still goes on: a message came before it. */
  public end(key: string): boolean {
    return this.#database.run("delete from turns where key = $key and state = 'working'", { key });
  }

  /** A turn is over, whether it works or still waits: one of a run's, which no other is beside. */
  public close(key: string): void {
    this.#database.run("delete from turns where key = $key", { key });
  }

  /** Someone stopped all turns of a chat; false when there were none. What waits for them is next. */
  public endIn(chat: string): boolean {
    return this.#database.run(`delete from turns where chat = $chat and ${isBegun}`, { chat });
  }
}
