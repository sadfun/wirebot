/**
 * A file of what Wirebot keeps, in SQLite. What is in it is all there is:
 * nobody has a copy in memory, and a call is over when it returns. So between
 * two calls with no `await` nothing else runs, and what a `transaction` writes
 * is there whole or not at all, whatever ends Wirebot meanwhile.
 *
 * Only the stores speak SQL. What changes several of them at once has `Atomic`.
 */
import { Database as Sqlite } from "bun:sqlite";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname } from "node:path";

/**
 * A step of a file's schema: `user_version` in it says how many it has taken.
 * One that was released stays as it is, and what changes later is a step after.
 */
export type Migration = (database: Database) => void;

/** What the `$names` in a statement stand for. */
type Values = Readonly<Record<string, string | number | null>>;

/** What makes a change of several stores one. */
export type Atomic = Pick<Database, "transaction">;

/** How long to wait for the file while another Wirebot has it, as one that is ending does. */
const waitMs = 5_000;

/**
 * Move a file to where it is kept from now on, once, whichever of two
 * Wirebots comes first. What goes there is a copy: whoever could write beside
 * the old file may hold another link to it.
 */
export function moveDatabase(old: string, path: string): void {
  if (existsSync(path) || !existsSync(old)) return;
  mkdirSync(dirname(path), { recursive: true });
  const copy = `${path}.new`;
  const turn = `${path}.moving`;
  // Those that start at once take turns, by the lock SQLite has on this file.
  const turns = new Sqlite(turn, { create: true, strict: true });
  try {
    turns.query(`pragma busy_timeout = ${waitMs}`).run({});
    turns.query("begin exclusive").run({});
    // Another Wirebot may have moved it meanwhile, and work with it by now.
    if (!existsSync(path)) {
      rmSync(copy, { force: true });
      copyDatabase(old, copy);
      // The old file goes once a power cut cannot undo the new one.
      sync(copy);
      renameSync(copy, path);
      sync(dirname(path));
      for (const end of ["", "-wal", "-shm"]) rmSync(`${old}${end}`, { force: true });
    }
    // Nobody needs a turn once the file is there.
    rmSync(turn, { force: true });
  } catch (error) {
    // One that waited for its turn finds the lock's file gone: the move is over.
    if (existsSync(path)) return;
    throw new Error(`Could not move ${old} to ${path}.`, { cause: error });
  } finally {
    turns.close();
  }
}

function copyDatabase(from: string, to: string): void {
  const sqlite = new Sqlite(from, { readwrite: true, strict: true });
  try {
    sqlite.query(`pragma busy_timeout = ${waitMs}`).run({});
    sqlite.query("vacuum into $to").run({ to });
  } finally {
    sqlite.close();
  }
}

function sync(path: string): void {
  const file = openSync(path, "r");
  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

export class Database {
  readonly #sqlite: Sqlite;

  /** Open a file, or make it, for this process alone; it takes the steps it lacks, all or none. */
  public constructor(path: string, migrations: readonly Migration[]) {
    mkdirSync(dirname(path), { recursive: true });
    this.#sqlite = new Sqlite(path, { create: true, strict: true });
    try {
      // SQLite gives the files it puts beside this one the same mode.
      chmodSync(path, 0o600);
      this.run(`pragma busy_timeout = ${waitMs}`);
      this.run("pragma locking_mode = exclusive");
      // A change counts once a power cut cannot undo it.
      this.run("pragma synchronous = full");
      this.transaction(() => this.migrate(path, migrations));
      this.run("pragma journal_mode = wal");
      // After the steps: one may put a new table in the place of one that others refer to.
      this.run("pragma foreign_keys = on");
    } catch (error) {
      this.close();
      if ((error as { readonly code?: string }).code !== "SQLITE_BUSY") throw error;
      throw new Error(`Another Wirebot works with ${path}.`, { cause: error });
    }
  }

  public all<Row>(statement: string, values: Values = {}): readonly Row[] {
    return this.#sqlite.query<Row>(statement).all(values);
  }

  /** The first row; undefined when there is none. */
  public get<Row>(statement: string, values: Values = {}): Row | undefined {
    return this.#sqlite.query<Row>(statement).get(values) ?? undefined;
  }

  /** What a statement finds that selects one column, of JSON. */
  public documents<T>(statement: string, values: Values = {}): readonly T[] {
    return this.all<Record<string, string>>(statement, values).flatMap((row) =>
      Object.values(row).map((json) => JSON.parse(json) as T),
    );
  }

  /** Run a statement; says whether it changed anything. */
  public run(statement: string, values: Values = {}): boolean {
    return this.#sqlite.query(statement).run(values).changes > 0;
  }

  /**
   * Keep all that `work` writes, or nothing when it throws; one inside another
   * is a part of it. It cannot wait for anything: what came after an `await`
   * would be outside.
   */
  public transaction<T>(work: () => T extends PromiseLike<unknown> ? never : T): T {
    return this.#sqlite.transaction(work).immediate();
  }

  public close(): void {
    this.#sqlite.close();
  }

  private migrate(path: string, migrations: readonly Migration[]): void {
    const taken = this.get<{ user_version: number }>("pragma user_version")?.user_version ?? 0;
    if (taken > migrations.length) throw new Error(`A newer Wirebot wrote ${path}.`);
    for (const step of migrations.slice(taken)) step(this);
    this.run(`pragma user_version = ${migrations.length}`);
  }
}
