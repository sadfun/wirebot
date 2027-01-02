/**
 * Messages on their way to the agents. One that takes a while to read, for its
 * files, keeps its place among those that come after it, and a stop or a new
 * session in its chat takes it back.
 */
import { aborted, KeyedSerialQueue } from "../shared/async.js";
import type { Arrival, InboundMessage, Read } from "./channel.js";
import type { OpenQuestion } from "./questions.js";

/** What is known of a message from when it came, before it is read. */
export interface Coming {
  readonly at: Date;
  readonly arrival: Arrival;
  /** The questions its chat had open: it can be the answer to none asked later. */
  readonly asked: readonly OpenQuestion[];
}

/** Messages given to the core in the order they came, however long one takes to read. */
export class ArrivalQueue {
  readonly #turns = new KeyedSerialQueue();
  readonly #receive: (message: InboundMessage, came: Coming) => Promise<void>;

  /** `receive` is the core's work on a message, which holds up no other. */
  public constructor(receive: (message: InboundMessage, came: Coming) => Promise<void>) {
    this.#receive = receive;
  }

  /**
   * Read a message in its turn, among those with the same `turn`, and give it
   * to the core. An urgent one waits for none before it, though what comes
   * after it waits for it. It resolves once the core is done with it.
   */
  public async take(came: Coming, read: Read, turn: string, isUrgent: boolean): Promise<void> {
    // The work in an object: who waits for the message to be read would wait for that too.
    const handOver = async () => ({ work: this.give(await readArriving(came, read), came) });
    const handedOver = isUrgent ? handOver() : undefined;
    // Its turn hears of a failure; until then it is nobody's.
    handedOver?.catch(() => undefined);
    const { work } = await this.#turns.run(turn, async () => await (handedOver ?? handOver()));
    await work;
  }

  /** Settles once the messages that came so far are with the core, or were taken back. */
  public async settled(): Promise<void> {
    await this.#turns.settled();
  }

  private async give(message: InboundMessage | undefined, came: Coming): Promise<void> {
    if (message !== undefined) await this.#receive(message, came);
  }
}

/** Read a message; undefined as well once it is taken back, however far the reading is. */
async function readArriving({ arrival }: Coming, read: Read): Promise<InboundMessage | undefined> {
  let message: InboundMessage | undefined;
  try {
    message = await Promise.race([read(), aborted(arrival.signal).then(() => undefined)]);
    return message;
  } finally {
    // The core ends the arrival of a message it gets.
    if (message === undefined) arrival.done();
  }
}
