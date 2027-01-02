/**
 * What Wirebot keeps of each session beside the agent: the options it last
 * had and the instructions it was given. An agent forgets some of the
 * options when a session closes (Codex its model, effort and mode), so
 * opening one again gives them back.
 */
import { createHash } from "node:crypto";
import { isKnown, type OptionValue } from "../acp/options.js";
import type { Database } from "../storage/database.js";
import { type LiveSession, type SessionRef, sessionKey } from "./session.js";

/** By id, in the order the agent lists them, the model first: it decides which efforts there are. */
export type Options = readonly (readonly [string, OptionValue])[];

export class SessionRecords {
  readonly #database: Database;

  public constructor(database: Database) {
    this.#database = database;
  }

  /** The option values the session last had, the model first. */
  public options(ref: SessionRef): Options {
    const [options] = this.#database.documents<Options>(
      "select options from sessions where key = $key",
      { key: sessionKey(ref) },
    );
    return options ?? [];
  }

  /** Whether the session was given these instructions. */
  public hasInstructions(ref: SessionRef, text: string): boolean {
    const given = this.#database.get<{ readonly instructions: string | null }>(
      "select instructions from sessions where key = $key",
      { key: sessionKey(ref) },
    );
    return (given?.instructions ?? digest("")) === digest(text);
  }

  /** Note the options the session has now. */
  public noteOptions(session: LiveSession): void {
    const options: Options = session.configOptions
      .filter(isKnown)
      .toSorted((left, right) => Number(isModel(right)) - Number(isModel(left)))
      .map((option) => [option.configId, option.currentValue]);
    this.keepOptions(session.ref, options);
  }

  public keepOptions(ref: SessionRef, options: Options): void {
    this.#database.run(
      `insert into sessions (key, options) values ($key, $options)
       on conflict do update set options = $options where options <> $options`,
      { key: sessionKey(ref), options: JSON.stringify(options) },
    );
  }

  public noteInstructions(session: LiveSession, text: string): void {
    this.#database.run(
      `insert into sessions values ($key, '[]', $instructions)
       on conflict do update set instructions = $instructions`,
      { key: sessionKey(session.ref), instructions: digest(text) },
    );
  }

  public forget(ref: SessionRef): void {
    this.#database.run("delete from sessions where key = $key", { key: sessionKey(ref) });
  }
}

function isModel(option: { readonly category?: string | null | undefined }): boolean {
  return option.category === "model";
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}
