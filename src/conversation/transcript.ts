/**
 * What was said in each chat, whichever agent said it: the user's messages
 * as the agent took them in and the replies as they were delivered. Agents
 * keep their own histories; this one is the chat's, so a model can read what
 * the user discussed with another model. Append-only JSON lines per chat.
 */
import { createHash } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { KeyedSerialQueue } from "../shared/async.js";
import { ensureDirectory, readFileIfExists } from "../shared/fs.js";

export interface TranscriptEntry {
  readonly at: string;
  readonly role: "user" | "agent";
  /** The agent and model that took in or wrote the message. */
  readonly agent: string;
  readonly model?: string;
  readonly session: string;
  readonly text: string;
}

export interface TranscriptMatch extends TranscriptEntry {
  /** Position from the start of the chat, for reading around a match. */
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

  public async read(conversation: string): Promise<readonly TranscriptEntry[]> {
    const contents = await readFileIfExists(this.path(conversation));
    if (contents === undefined) return [];
    return contents
      .split("\n")
      .filter((line) => line.length > 0)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as TranscriptEntry];
        } catch {
          return [];
        }
      });
  }

  /** Messages containing every word of `query`, newest first, cut around the first word. */
  public async search(
    conversation: string,
    query: string,
    limit: number,
  ): Promise<readonly TranscriptMatch[]> {
    const words = query
      .toLowerCase()
      .split(/\s+/u)
      .filter((word) => word.length > 0);
    if (words.length === 0) return [];
    const entries = await this.read(conversation);
    const matches: TranscriptMatch[] = [];
    for (let index = entries.length - 1; index >= 0 && matches.length < limit; index -= 1) {
      const entry = entries[index];
      if (entry === undefined) continue;
      const lower = entry.text.toLowerCase();
      if (!words.every((word) => lower.includes(word))) continue;
      matches.push({ ...entry, index, text: snippet(entry.text, lower.indexOf(words[0] ?? "")) });
    }
    return matches;
  }

  private path(conversation: string): string {
    const name = createHash("sha256").update(conversation).digest("hex").slice(0, 32);
    return join(this.#directory, `${name}.jsonl`);
  }
}

function snippet(text: string, at: number): string {
  if (text.length <= snippetRadius * 2) return text;
  const start = Math.max(0, at - snippetRadius);
  const end = Math.min(text.length, at + snippetRadius);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}
