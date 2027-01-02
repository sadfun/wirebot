/**
 * Joining an album into one message. Telegram brings its items one by one,
 * close together, and says neither how many there are nor which is the last:
 * the album is whole once none has come for a moment.
 */
import type { Message } from "grammy/types";

/** Items come within a round trip to Telegram of each other. */
const quietMs = 500;

/** An album's messages, in order; any other message is one of its own. */
export type AlbumMessages = readonly [Message, ...Message[]];

interface Album {
  readonly messages: [Message, ...Message[]];
  readonly whole: Promise<AlbumMessages>;
  readonly quiet: NodeJS.Timeout;
}

export class AlbumCollector {
  readonly #albums = new Map<string, Album>();

  /** Put an item with its album, which is given once it is whole. The first item to come stands for it. */
  public join(id: string, item: Message): { isFirst: boolean; whole: Promise<AlbumMessages> } {
    const begun = this.#albums.get(id);
    if (begun !== undefined) {
      begun.messages.push(item);
      begun.quiet.refresh();
      return { isFirst: false, whole: begun.whole };
    }
    const messages: Album["messages"] = [item];
    const { promise: whole, resolve } = Promise.withResolvers<AlbumMessages>();
    const quiet = setTimeout(() => {
      this.#albums.delete(id);
      resolve(messages);
    }, quietMs);
    this.#albums.set(id, { messages, whole, quiet });
    return { isFirst: true, whole };
  }
}
