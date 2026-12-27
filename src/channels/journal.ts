/**
 * A messenger's events, as it sent them, one JSON line each, in a file that
 * agents' scripts follow with `tail -F`: Wirebot alone holds the bot's update
 * stream, and this is the copy any number of readers may take. Each line says
 * whether Wirebot took the event as its own, which a script then leaves alone.
 * Writing holds nothing up, never throws, and a failure only logs.
 */
import { appendFile, mkdir, open, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { jsonLine } from "../shared/text.js";

/** Past this a file is renamed to `.1` and a new one begun: a messenger keeps about twice it. */
const rotationBytes = 50 * 1024 * 1024;

/** Write an event's line, saying whether Wirebot took it as its own. Only the first call counts. */
export type Decide = (toWirebot: boolean) => void;

export class Journal {
  readonly #file: string;
  readonly #logger: Logger;
  #lines: string[] = [];
  #writing: Promise<void> | undefined;
  /** Unknown until the file has been looked at, and again after a failure. */
  #size: number | undefined;
  #failing = false;

  public constructor(file: string, logger: Logger) {
    this.#file = file;
    this.#logger = logger;
  }

  /** Write an event Wirebot has decided on. */
  public write(event: unknown, toWirebot: boolean): void {
    this.hold(event)(toWirebot);
  }

  /**
   * Take an event as it is now, for a line written once Wirebot has decided
   * what it is to it: the caller may go on to change it, or hand it to whoever
   * does.
   */
  public hold(event: unknown): Decide {
    const json = this.serialise(event);
    let decided = false;
    return (toWirebot) => {
      if (json === undefined || decided) return;
      decided = true;
      const at = new Date().toISOString();
      this.append(`{"at":"${at}","to_wirebot":${toWirebot},"event":${json}}\n`);
    };
  }

  /** Resolves once every line given so far is in the file, or could not be put there. */
  public async settled(): Promise<void> {
    while (this.#writing !== undefined) await this.#writing;
  }

  private serialise(event: unknown): string | undefined {
    try {
      const json = JSON.stringify(event);
      if (json !== undefined) return jsonLine(json);
      this.#logger.warn("An event was left out of the journal: it has no JSON form");
    } catch (error) {
      this.#logger.warn("An event was left out of the journal", { error: errorMessage(error) });
    }
    return undefined;
  }

  /** Lines go out in the order they came, those that come meanwhile together. */
  private append(line: string): void {
    this.#lines.push(line);
    this.#writing ??= this.drain();
  }

  private async drain(): Promise<void> {
    while (this.#lines.length > 0) {
      const text = this.#lines.join("");
      this.#lines = [];
      await this.put(text);
    }
    this.#writing = undefined;
  }

  private async put(lines: string): Promise<void> {
    try {
      let text = lines;
      let size = this.#size;
      if (size === undefined) {
        size = await this.sizeNow();
        // A line a crash or a full disk cut short would swallow the next one.
        if (size > 0 && !(await endsLine(this.#file, size))) text = `\n${lines}`;
      }
      // A rename keeps a reader at the old file until it has read it out; `tail -F` then opens the new one.
      if (size > 0 && size + Buffer.byteLength(text) > rotationBytes) {
        await rename(this.#file, `${this.#file}.1`);
        size = 0;
        text = lines;
      }
      await appendFile(this.#file, text, { mode: 0o600 });
      this.#size = size + Buffer.byteLength(text);
      this.#failing = false;
    } catch (error) {
      this.#size = undefined;
      // Once for each spell of trouble, such as a full disk, not once for each event.
      if (!this.#failing) {
        this.#logger.warn("Could not write to the event journal", {
          file: this.#file,
          error: errorMessage(error),
        });
      }
      this.#failing = true;
    }
  }

  private async sizeNow(): Promise<number> {
    await mkdir(dirname(this.#file), { recursive: true, mode: 0o700 });
    try {
      return (await stat(this.#file)).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  }
}

/** Whether a file of `size` bytes ends with a whole line. */
async function endsLine(file: string, size: number): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    return last[0] === 0x0a;
  } finally {
    await handle.close();
  }
}
