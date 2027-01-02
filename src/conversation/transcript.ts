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
   * Whose words they are: `user`, a person's to Wirebot; `agent`, an agent's;
   * `wirebot`, Wirebot's own, such as how a task ended. Beta15 and before kept
   * a person's words that were not to Wirebot too, as `chat`, which no session is given.
   */
  readonly role: "user" | "agent" | "wirebot";
  /** Who said it, as people there know them. */
  readonly name?: string;
  /** The agent and model that took in or wrote the message, and their session. */
  readonly agent?: string;
  readonly model?: string;
  readonly session?: string;
  /** The names of the files that went with an agent's words. */
  readonly files?: readonly string[];
  /** What the agent did before it answered, step by step: its tools, what it wrote on the way. */
  readonly did?: readonly string[];
  /** How a reply ended, when it did not end by itself. */
  readonly ended?: "stopped" | "failed" | "limit";
  /** What went wrong, when the agent said. */
  readonly failure?: string;
  /** Nobody in the chat got the text: an agent's own, as it ended its work in bot mode. */
  readonly unsent?: boolean;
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
  "a JSON object per line, #0 the first, with `text` and, for an agent's answer, what it did before it (`did`); a text that is `unsent` nobody in the chat got";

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
    const entries = this.#database.documents<IndexedEntry>(
      `select json_set(entry, '$.index', number) from entries
       where chat = $chat and number >= $seen
         and entry ->> 'role' <> 'chat' and entry ->> 'session' is not $session
       order by number`,
      { chat: digest(conversation), seen, session },
    );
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
export function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}
