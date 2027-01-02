/**
 * What was said in each chat, whoever it was said to: people's messages as
 * the agent took them in, its replies as they were delivered with what it did
 * for them, and Wirebot's own word. Agents
 * keep their own histories; this one is the chat's, which every agent that
 * joins it is given.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { atomicWriteFile } from "../shared/fs.js";
import { jsonLine } from "../shared/text.js";
import type { Database } from "../storage/database.js";

export interface TranscriptEntry {
  readonly at: string;
  /**
   * Whose words they are: `user`, a person's to Wirebot; `chat`, a person's in
   * the chat, though not to Wirebot, as beta15 and before kept them, which no
   * session is given; `agent`, an agent's; `wirebot`, Wirebot's own, such as how
   * a task ended.
   */
  readonly role: "user" | "agent" | "chat" | "wirebot";
  /** Who said it, as people there know them. */
  readonly name?: string;
  /** The agent and model that took in or wrote the message, and their session. */
  readonly agent?: string;
  readonly model?: string;
  readonly session?: string;
  /** The chat an agent sent the message from, when it sent it here from another. */
  readonly from?: string;
  /** The names of the files that went with an agent's words. */
  readonly files?: readonly string[];
  /** What the agent did before it answered, step by step: its tools, what it wrote on the way. */
  readonly did?: readonly string[];
  /** How a reply ended, when it did not end by itself. */
  readonly ended?: "stopped" | "failed" | "limit";
  /** What went wrong, when the agent said. */
  readonly failure?: string;
  readonly text: string;
}

/** Words on their way to an agent, as the chat's record keeps them. */
export type Incoming = Pick<TranscriptEntry, "name" | "text"> & {
  readonly role: "user" | "wirebot";
};

export interface IndexedEntry extends TranscriptEntry {
  /** Position from the start of the chat, for reading around an entry. */
  readonly index: number;
}

/** What a session has not been given of its chat. */
export interface Unseen {
  readonly entries: readonly IndexedEntry[];
  /** The chat's length: the session has seen it all once it has taken these in. */
  readonly length: number;
}

/** How an agent reads the file of a chat's record that Wirebot names to it. */
export const recordFormat =
  "a JSON object per line, #0 the first, with `text` and, for an agent's answer, what it did before it (`did`)";

export class Transcripts {
  readonly #database: Database;
  readonly #directory: string;

  /** `directory` is for the records that agents read themselves. */
  public constructor(database: Database, directory: string) {
    this.#database = database;
    this.#directory = directory;
  }

  public append(conversation: string, entry: TranscriptEntry): void {
    this.#database.run(
      `insert into entries
       select $chat, coalesce(max(number) + 1, 0), $entry from entries where chat = $chat`,
      { chat: digest(conversation), entry: JSON.stringify(entry) },
    );
  }

  /** How many entries the chat has. */
  public length(conversation: string): number {
    const last = this.#database.get<{ readonly length: number | null }>(
      "select max(number) + 1 as length from entries where chat = $chat",
      { chat: digest(conversation) },
    );
    return last?.length ?? 0;
  }

  /** When the chat's latest entry is from; undefined when it has none. */
  public lastAt(conversation: string): string | undefined {
    const last = this.#database.get<{ readonly at: string }>(
      "select entry ->> 'at' as at from entries where chat = $chat order by number desc limit 1",
      { chat: digest(conversation) },
    );
    return last?.at;
  }

  /**
   * What the chat holds that a session was not given: from position `seen` on,
   * without what the session itself was told and said, or what people said in
   * the chat though not to Wirebot.
   */
  public unseen(conversation: string, session: string, seen: number): Unseen {
    const rows = this.#database.all<{ readonly number: number; readonly entry: string }>(
      "select number, entry from entries where chat = $chat and number >= $seen order by number",
      { chat: digest(conversation), seen },
    );
    const entries = rows
      .map(({ number, entry }): IndexedEntry => ({ ...JSON.parse(entry), index: number }))
      .filter((entry) => entry.role !== "chat" && entry.session !== session);
    return { entries, length: this.length(conversation) };
  }

  /** The answers of agents in the chat since then. */
  public answers(conversation: string, since: string): readonly TranscriptEntry[] {
    return this.#database.documents(
      `select entry from entries
       where chat = $chat and entry ->> 'role' = 'agent' and entry ->> 'at' >= $since
       order by number`,
      { chat: digest(conversation), since },
    );
  }

  /** The chat's record as it is now, in a file for an agent to read; returns its path. */
  public file(conversation: string): string {
    const chat = digest(conversation);
    const path = join(this.#directory, `${chat}.jsonl`);
    const entries = this.#database.all<{ readonly entry: string }>(
      "select entry from entries where chat = $chat order by number",
      { chat },
    );
    atomicWriteFile(path, entries.map(({ entry }) => `${jsonLine(entry)}\n`).join(""));
    return path;
  }
}

/** What a chat goes by here, and its file by its name: a key may hold what no file's name can. */
function digest(conversation: string): string {
  return createHash("sha256").update(conversation).digest("hex").slice(0, 32);
}
