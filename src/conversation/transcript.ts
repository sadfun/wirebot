/**
 * What was said in each chat, whoever it was said to: people's messages as
 * the agent took them in, its replies as they were delivered with what it did
 * for them, what people said to each other, and Wirebot's own word. Agents
 * keep their own histories; this one is the chat's, which every agent that
 * joins it is given. Append-only JSON lines per chat.
 */
import { createHash } from "node:crypto";
import { appendFile, open, stat } from "node:fs/promises";
import { join } from "node:path";
import { KeyedSerialQueue } from "../shared/async.js";
import { ensureDirectory } from "../shared/fs.js";

export interface TranscriptEntry {
  readonly at: string;
  /**
   * Whose words they are: `user`, a person's to Wirebot; `chat`, a person's in
   * the chat, though not to Wirebot; `agent`, an agent's; `wirebot`, Wirebot's
   * own, such as how a task ended.
   */
  readonly role: "user" | "agent" | "chat" | "wirebot";
  /** The messenger's id of a person's message, which is kept once. */
  readonly id?: string;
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
export type Incoming = Pick<TranscriptEntry, "id" | "name" | "text"> & {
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
const snippetRadius = 300;

export class Transcripts {
  readonly #directory: string;
  /** Appends to one chat's file, one at a time. */
  readonly #writes = new KeyedSerialQueue();
  /** The messengers' ids on record, by file: read from it once, then kept with it. */
  readonly #ids = new Map<string, Set<string>>();
  /** How far each file was last read, so that a message reads what came since, not a chat of years. */
  readonly #read = new Map<string, Place>();
  #directoryReady: Promise<void> | undefined;

  public constructor(directory: string) {
    this.#directory = directory;
  }

  public async append(conversation: string, entry: TranscriptEntry): Promise<void> {
    const path = this.path(conversation);
    await this.#writes.run(path, async () => await this.write(path, [entry]));
  }

  /** Keep messages that may be on record already, by their ids. */
  public async appendNew(conversation: string, entries: readonly TranscriptEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const path = this.path(conversation);
    await this.#writes.run(path, async () => {
      const known = await this.ids(conversation);
      const fresh = entries.filter(({ id }) => id === undefined || !known.has(id));
      if (fresh.length > 0) await this.write(path, fresh);
    });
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
   * without what the session itself was told and said. A session from before
   * Wirebot noted what each had seen (`seen` null) saw all up to its last word.
   */
  public async unseen(conversation: string, session: string, seen: number | null): Promise<Unseen> {
    return await this.#writes.run(
      this.path(conversation),
      async () => await this.readUnseen(conversation, session, seen),
    );
  }

  /** Up to `limit` entries before position `before`, or the latest ones; oldest first. */
  public async history(
    conversation: string,
    before: number | undefined,
    limit: number,
  ): Promise<readonly IndexedEntry[]> {
    const page: IndexedEntry[] = [];
    for await (const entry of this.entries(conversation)) {
      if (before !== undefined && entry.index >= before) break;
      keepLast(page, entry, limit);
    }
    return page;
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

  /** Messages containing every word of `query`, newest first, cut around the first word. */
  public async search(
    conversation: string,
    query: string,
    limit: number,
  ): Promise<readonly IndexedEntry[]> {
    const words = query
      .toLowerCase()
      .split(/\s+/u)
      .filter((word) => word.length > 0);
    if (words.length === 0) return [];
    const matches: IndexedEntry[] = [];
    for await (const entry of this.entries(conversation)) {
      const lower = entry.text.toLowerCase();
      if (!words.every((word) => lower.includes(word))) continue;
      const { did: _did, ...found } = entry;
      keepLast(
        matches,
        { ...found, text: snippet(entry.text, lower.indexOf(words[0] ?? "")) },
        limit,
      );
    }
    return matches.reverse();
  }

  private async readUnseen(
    conversation: string,
    session: string,
    seen: number | null,
  ): Promise<Unseen> {
    const path = this.path(conversation);
    const read = this.#read.get(path) ?? start;
    // Nothing is written meanwhile: writing waits its turn behind this.
    const offset = await sizeOf(path);
    const from = seen !== null && seen >= read.index && offset >= read.offset ? read : start;
    let entries: IndexedEntry[] = [];
    let spoke = false;
    let length = from.index;
    for await (const entry of this.entries(conversation, from)) {
      length = entry.index + 1;
      if (entry.session === session) {
        spoke = true;
        if (seen === null) entries = [];
      } else if (seen === null || entry.index >= seen) {
        entries.push(entry);
      }
    }
    this.#read.set(path, { index: length, offset });
    return { entries: seen === null && !spoke ? [] : entries, length };
  }

  private async ids(conversation: string): Promise<ReadonlySet<string>> {
    const path = this.path(conversation);
    const known = this.#ids.get(path);
    if (known !== undefined) return known;
    const ids = new Set<string>();
    for await (const { id } of this.entries(conversation)) if (id !== undefined) ids.add(id);
    this.#ids.set(path, ids);
    return ids;
  }

  private async write(path: string, entries: readonly TranscriptEntry[]): Promise<void> {
    this.#directoryReady ??= ensureDirectory(this.#directory);
    await this.#directoryReady;
    // On lines of their own also after one that a crash or a full disk cut short.
    await appendFile(path, `\n${entries.map(lineOf).join("")}`, { mode: 0o600 });
    const ids = this.#ids.get(path);
    for (const { id } of entries) if (id !== undefined) ids?.add(id);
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

  private path(conversation: string): string {
    const name = createHash("sha256").update(conversation).digest("hex").slice(0, 32);
    return join(this.#directory, `${name}.jsonl`);
  }
}

/** Readers of lines end one at these two as well, which JSON leaves as they are. */
function lineOf(entry: TranscriptEntry): string {
  const json = JSON.stringify(entry);
  return `${json.replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029")}\n`;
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

function keepLast<T>(kept: T[], item: T, limit: number): void {
  kept.push(item);
  if (kept.length > limit) kept.shift();
}

function snippet(text: string, at: number): string {
  if (text.length <= snippetRadius * 2) return text;
  const start = Math.max(0, at - snippetRadius);
  const end = Math.min(text.length, at + snippetRadius);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}
