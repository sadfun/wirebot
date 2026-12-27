/**
 * What was said in each chat, whoever it was said to: people's messages as
 * the agent took them in, its replies as they were delivered with what it did
 * for them, and Wirebot's own word. Agents
 * keep their own histories; this one is the chat's, which every agent that
 * joins it is given. Append-only JSON lines per chat.
 */
import { createHash } from "node:crypto";
import { appendFile, open, stat } from "node:fs/promises";
import { join } from "node:path";
import { KeyedSerialQueue } from "../shared/async.js";
import { ensureDirectory } from "../shared/fs.js";
import { jsonLine } from "../shared/text.js";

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

/** A place in a chat's file: where the entry of an index begins, or will. */
interface Place {
  readonly index: number;
  readonly offset: number;
}

const start: Place = { index: 0, offset: 0 };

/**
 * How an agent reads a chat's file where Wirebot names it: `write` puts a
 * blank line before each entry, and a line that a crash or a full disk cut
 * short stays, so the entries are the lines that parse, numbered as
 * `entries` numbers them.
 */
export const recordFormat =
  "a JSON object per line, #0 the first, with `text` and, for an agent's answer, what it did before it (`did`); a line that does not parse is no entry";

export class Transcripts {
  readonly #directory: string;
  /** Appends to one chat's file, one at a time. */
  readonly #writes = new KeyedSerialQueue();
  /** How far each file was last read, so that a message reads what came since, not a chat of years. */
  readonly #read = new Map<string, Place>();
  #directoryReady: Promise<void> | undefined;

  public constructor(directory: string) {
    this.#directory = directory;
  }

  public async append(conversation: string, entry: TranscriptEntry): Promise<void> {
    const path = this.path(conversation);
    await this.#writes.run(path, async () => await this.write(path, entry));
  }

  /** How many entries the chat has, once those on their way are kept. */
  public async length(conversation: string): Promise<number> {
    return await this.#writes.run(this.path(conversation), async () => {
      let length = 0;
      for await (const entry of this.entries(conversation)) length = entry.index + 1;
      return length;
    });
  }

  /**
   * What the chat holds that a session was not given: from position `seen` on,
   * without what the session itself was told and said, or what people said in
   * the chat though not to Wirebot.
   */
  public async unseen(conversation: string, session: string, seen: number): Promise<Unseen> {
    return await this.#writes.run(
      this.path(conversation),
      async () => await this.readUnseen(conversation, session, seen),
    );
  }

  /** The last entry that `matches`, once those on their way are kept. */
  public async last(
    conversation: string,
    matches: (entry: TranscriptEntry) => boolean,
  ): Promise<IndexedEntry | undefined> {
    return await this.#writes.run(this.path(conversation), async () => {
      let last: IndexedEntry | undefined;
      for await (const entry of this.entries(conversation)) {
        if (matches(entry)) last = entry;
      }
      return last;
    });
  }

  private async readUnseen(conversation: string, session: string, seen: number): Promise<Unseen> {
    const path = this.path(conversation);
    const read = this.#read.get(path) ?? start;
    // Nothing is written meanwhile: writing waits its turn behind this.
    const offset = await sizeOf(path);
    const from = seen >= read.index && offset >= read.offset ? read : start;
    const entries: IndexedEntry[] = [];
    let length = from.index;
    for await (const entry of this.entries(conversation, from)) {
      length = entry.index + 1;
      // A `chat` entry is given to none, but it counts: indexes and `seen` count every entry.
      if (entry.role !== "chat" && entry.session !== session && entry.index >= seen) {
        entries.push(entry);
      }
    }
    this.#read.set(path, { index: length, offset });
    return { entries, length };
  }

  private async write(path: string, entry: TranscriptEntry): Promise<void> {
    this.#directoryReady ??= ensureDirectory(this.#directory);
    await this.#directoryReady;
    // On a line of its own also after one that a crash or a full disk cut short.
    await appendFile(path, `\n${jsonLine(JSON.stringify(entry))}\n`, { mode: 0o600 });
  }

  /** The chat's entries, from its start or a known place, read a line at a time: a chat's history only grows. */
  private async *entries(conversation: string, from = start): AsyncGenerator<IndexedEntry> {
    const file = await open(this.path(conversation)).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (file === undefined) return;
    try {
      let { index } = from;
      for await (const line of file.readLines({ start: from.offset })) {
        const entry = parse(line);
        if (entry === undefined) continue;
        yield { ...entry, index };
        index += 1;
      }
    } finally {
      await file.close();
    }
  }

  /** The chat's file, which agents may read themselves: a JSON line per entry. */
  public path(conversation: string): string {
    const name = createHash("sha256").update(conversation).digest("hex").slice(0, 32);
    return join(this.#directory, `${name}.jsonl`);
  }
}

async function sizeOf(path: string): Promise<number> {
  return await stat(path).then(
    ({ size }) => size,
    () => 0,
  );
}

/** A line cut short, as by a crash mid-append, is skipped. */
function parse(line: string): TranscriptEntry | undefined {
  if (line.length === 0) return undefined;
  try {
    return JSON.parse(line) as TranscriptEntry;
  } catch {
    return undefined;
  }
}
