/**
 * Messages on their way to the core. One that takes a while to read, for its
 * files, is known to the core from when it came, so that a stop or a new
 * session in its chat takes it back.
 */
import type { Arrival, InboundMessage } from "../core/channel.js";
import { KeyedSerialQueue } from "../shared/async.js";

/** What a message reads as; undefined when there is nothing in it for the core. */
type Read = () => Promise<InboundMessage | undefined>;

/** Read a message; undefined as well once it is taken back, however far the reading is. */
async function readArriving(arrival: Arrival, read: Read): Promise<InboundMessage | undefined> {
  let message: InboundMessage | undefined;
  try {
    message = await Promise.race([read(), takenBack(arrival.signal)]);
    return message === undefined ? undefined : { ...message, arrival };
  } finally {
    // The core ends the arrival of a message it gets.
    if (message === undefined) arrival.done();
  }
}

/** Each chat's messages, given to the core in the order they came, however long one takes to read. */
export class ArrivalQueue {
  readonly #turns = new KeyedSerialQueue();
  readonly #deliver: (message: InboundMessage) => Promise<void>;

  /** `deliver` gives a message to the core; its work on one holds up no other. */
  public constructor(deliver: (message: InboundMessage) => Promise<void>) {
    this.#deliver = deliver;
  }

  /** Take a message in its turn. It resolves once the core is done with it. */
  public async take(chat: string, arrival: Arrival, read: Read): Promise<void> {
    // In an object, as the queue would wait for a promise itself.
    const { delivered } = await this.#turns.run(chat, async () => ({
      delivered: this.give(await readArriving(arrival, read)),
    }));
    await delivered;
  }

  /**
   * Take a command that takes back the messages before it: it waits for none
   * of them, though what comes after it waits for it.
   */
  public async takeNow(chat: string, arrival: Arrival, read: Read): Promise<void> {
    const reading = readArriving(arrival, read);
    const delivered = reading.then(async (message) => await this.give(message));
    await Promise.all([
      delivered,
      this.#turns.run(chat, async () => void (await reading.catch(() => undefined))),
    ]);
  }

  /** Settles once the messages that came so far are with the core, or were taken back. */
  public async settled(): Promise<void> {
    await this.#turns.settled();
  }

  private async give(message: InboundMessage | undefined): Promise<void> {
    if (message === undefined) return;
    await this.#deliver(message);
    // One the connector answered itself never reached the core, which ends the others.
    message.arrival?.done();
  }
}

async function takenBack(signal: AbortSignal): Promise<undefined> {
  if (signal.aborted) return undefined;
  return await new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(undefined), { once: true });
  });
}
