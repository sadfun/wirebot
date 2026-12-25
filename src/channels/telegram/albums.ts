/**
 * Joining an album into one message. Telegram brings its items one by one,
 * close together, and says neither how many there are nor which is the last:
 * the album is whole once none has come for a moment, or once the same person
 * says something else, since a chat's messages keep their order.
 */
import type { Message } from "grammy/types";
import type { ArrivingMessage } from "./arriving.js";

/** Items come within a round trip to Telegram of each other. */
const quietMs = 500;

interface Album {
  readonly id: string;
  readonly message: ArrivingMessage;
  timer: NodeJS.Timeout;
}

export class AlbumCollector {
  /** The album each sender is in the middle of: a person in a chat. */
  readonly #albums = new Map<string, Album>();
  readonly #complete: (sender: string, message: ArrivingMessage) => void;

  /** `complete` gets each album once, whole. */
  public constructor(complete: (sender: string, message: ArrivingMessage) => void) {
    this.#complete = complete;
  }

  /** Take an item of the album `id`; `begin` makes a message of it when it is the first. */
  public add(sender: string, id: string, item: Message, begin: () => ArrivingMessage): void {
    const album = this.#albums.get(sender);
    if (album?.id === id) {
      album.message.join(item);
      clearTimeout(album.timer);
      album.timer = this.timer(sender);
      return;
    }
    this.flush(sender);
    this.#albums.set(sender, { id, message: begin(), timer: this.timer(sender) });
  }

  /** The sender's album has all its items. */
  public flush(sender: string): void {
    const album = this.#albums.get(sender);
    if (album === undefined) return;
    clearTimeout(album.timer);
    this.#albums.delete(sender);
    this.#complete(sender, album.message);
  }

  public flushAll(): void {
    for (const sender of [...this.#albums.keys()]) this.flush(sender);
  }

  private timer(sender: string): NodeJS.Timeout {
    return setTimeout(() => this.flush(sender), quietMs);
  }
}
