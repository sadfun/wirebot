/**
 * The tasks sessions have handed over: whose each is, in which chat it runs
 * and how it stands. Its conversation is kept as any chat's is, in the record
 * of its chat, and only pointed at from here.
 */
import type { ProviderReference } from "../core/channel.js";
import type { Database } from "../storage/database.js";
import type { SessionRef } from "./session.js";

/** The scheduled run a task was handed over in: its session hears how the task ended, not its chat's. */
export interface TaskRun extends SessionRef {
  readonly id: string;
  readonly name: string;
  /** Its session was its own, not the chat's: once it is the chat's, the person has continued the run. */
  readonly apart: boolean;
}

export interface Task {
  readonly id: string;
  readonly title: string;
  readonly agent: string;
  readonly model?: string | undefined;
  /** The chat opened for the person to follow it in; without one it works hidden. */
  readonly opened?:
    | { readonly key: string; readonly title: string; readonly target: ProviderReference }
    | undefined;
  readonly from: {
    /** The chat of the session that handed it over: a person's, or another task's. */
    readonly chat: string;
    readonly connector: string;
    /** The person's chat all of it is for, and where in it the bot writes. */
    readonly personChat: string;
    readonly target?: ProviderReference | undefined;
    readonly owner: ProviderReference;
    readonly run?: TaskRun | undefined;
    /** Nobody can be asked there: a scheduled run, or a task of one. */
    readonly unattended: boolean;
  };
  readonly state: "working" | "done" | "stopped" | "failed";
  /** Why it failed. */
  readonly reason?: string | undefined;
  readonly startedAt: string;
  /** When its last reply ended, which finds the reply in the record of its chat. */
  readonly endedAt?: string | undefined;
  /** The session that handed it over has been told how it ended, or need not be. */
  readonly reported: boolean;
}

/** The chat a task runs in, as the database works it out too: the one opened for it, or one nobody sees. */
export function chatOf(task: Pick<Task, "id" | "opened">): string {
  return task.opened?.key ?? `task:${task.id}`;
}

export class Tasks {
  readonly #database: Database;

  public constructor(database: Database) {
    this.#database = database;
  }

  public working(): readonly Task[] {
    return this.#database.documents("select task from tasks where state = 'working'");
  }

  /** Those that have ended, which the session that handed them over has yet to be told. */
  public untold(): readonly Task[] {
    return this.#database.documents(
      "select task from tasks where state <> 'working' and not task ->> 'reported' order by number",
    );
  }

  public find(id: string): Task | undefined {
    return this.#database.documents<Task>("select task from tasks where id = $id", { id })[0];
  }

  /** The task a chat is. */
  public at(chat: string): Task | undefined {
    return this.#database.documents<Task>("select task from tasks where chat = $chat", { chat })[0];
  }

  /** The tasks handed over in a chat. */
  public from(chat: string): readonly Task[] {
    return this.#database.documents("select task from tasks where giver = $chat order by number", {
      chat,
    });
  }

  /** Those of them that work, or have ended and are not told of yet: what the chat is still to hear. */
  public unsettledFrom(chat: string): readonly Task[] {
    return this.from(chat).filter((task) => task.state === "working" || !task.reported);
  }

  public add(task: Task): void {
    this.#database.run("insert into tasks (task) values ($task)", { task: JSON.stringify(task) });
  }

  /** Change a task, and return it as it then is; undefined when it is not there. */
  public change(id: string, change: Partial<Task>): Task | undefined {
    const known = this.find(id);
    if (known === undefined) return undefined;
    const task = { ...known, ...change };
    this.#database.run("update tasks set task = $task where id = $id", {
      id,
      task: JSON.stringify(task),
    });
    return task;
  }
}
