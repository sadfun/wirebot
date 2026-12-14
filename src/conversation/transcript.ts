/**
 * What was said in each chat, whichever agent said it: the user's messages
 * as the agent took them in and the replies as they were delivered. Agents
 * keep their own histories; this one is the chat's, so a model can read what
 * the user discussed with another model. Append-only JSON lines per chat.
 */
import { createHash } from "node:crypto";
import { appendFile, open } from "node:fs/promises";
import { join } from "node:path";
import { KeyedSerialQueue } from "../shared/async.js";
import { ensureDirectory } from "../shared/fs.js";

export interface TranscriptEntry {
  readonly at: string;
  readonly role: "user" | "agent";
  /** The agent and model that took in or wrote the message. */
  readonly agent: string;
  readonly model?: string;
  readonly session: string;
  /** The chat an agent sent the message from, when it sent it here from another. */
  readonly from?: string;
  readonly text: string;
}

export interface IndexedEntry extends TranscriptEntry {
  /** Position from the start of the chat, for reading around an entry. */
  readonly index: number;
}

const snippetRadius = 300;

export class Transcripts {
  readonly #directory: string;
  /** Appends to one chat's file, one at a time. */
  readonly #writes = new KeyedSerialQueue();
  #directoryReady: Promise<void> | undefined;

  public constructor(directory: string) {
    this.#directory = directory;
  }

  public async append(conversation: string, entry: TranscriptEntry): Promise<void> {
    const path = this.path(conversation);
    await this.#writes.run(path, async () => {
      this.#directoryReady ??= ensureDirectory(this.#directory);
      await this.#directoryReady;
      await appendFile(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    });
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
      keepLast(
        matches,
        { ...entry, text: snippet(entry.text, lower.indexOf(words[0] ?? "")) },
        limit,
      );
    }
    return matches.reverse();
  }

  /** The chat's entries from its start, read a line at a time: a chat's history only grows. */
  private async *entries(conversation: string): AsyncGenerator<IndexedEntry> {
    const file = await open(this.path(conversation)).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (file === undefined) return;
    try {
      let index = 0;
      for await (const line of file.readLines()) {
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
