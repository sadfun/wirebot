/**
 * Joining an album into one message. Telegram brings its items one by one,
 * close together, and says neither how many there are nor which is the last:
 * the album is whole once none has come for a moment, or once the same person
 * says something else, since a chat's messages keep their order.
 */
import type { Message } from "grammy/types";

/** Items come within a round trip to Telegram of each other. */
const quietMs = 500;

/** An album's messages, in order. */
export type AlbumMessages = readonly [Message, ...Message[]];

interface Album {
  readonly id: string;
  readonly messages: [Message, ...Message[]];
  timer: NodeJS.Timeout;
}

export class AlbumCollector {
  /** The album each sender is in the middle of: a person in a chat. */
  readonly #albums = new Map<string, Album>();
  readonly #complete: (sender: string, album: AlbumMessages) => void;

  /** `complete` gets each album once, whole. */
  public constructor(complete: (sender: string, album: AlbumMessages) => void) {
    this.#complete = complete;
  }

  /** Take an item of the album `id`. */
  public add(sender: string, id: string, item: Message): void {
    const album = this.#albums.get(sender);
    if (album?.id === id) {
      album.messages.push(item);
      clearTimeout(album.timer);
      album.timer = this.timer(sender);
      return;
    }
    this.flush(sender);
    this.#albums.set(sender, { id, messages: [item], timer: this.timer(sender) });
  }

  /** The sender's album has all its items. */
  public flush(sender: string): void {
    const album = this.#albums.get(sender);
    if (album === undefined) return;
    clearTimeout(album.timer);
    this.#albums.delete(sender);
    this.#complete(sender, album.messages);
  }

  public flushAll(): void {
    for (const sender of [...this.#albums.keys()]) this.flush(sender);
  }

  private timer(sender: string): NodeJS.Timeout {
    return setTimeout(() => this.flush(sender), quietMs);
  }
}
