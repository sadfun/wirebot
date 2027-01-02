/** Trying again what a messenger did not take for now. */
import { setTimeout as sleep } from "node:timers/promises";

/**
 * The pauses an answer waits for a messenger that is away, a little over a
 * minute together. All messages of the answer share them: it does not wait
 * that long for each.
 */
export function answerPauses(): ArrayIterator<number> {
  return [1_000, 2_000, 4_000, 8_000, 16_000, 32_000].values();
}

/** Do the work, and again after each of the pauses for as long as what stops it passes. */
export async function patiently<T>(
  work: () => Promise<T>,
  passes: (error: unknown) => boolean,
  pausesMs: ArrayIterator<number>,
): Promise<T> {
  for (;;) {
    try {
      return await work();
    } catch (error) {
      const pause = passes(error) ? pausesMs.next().value : undefined;
      if (pause === undefined) throw error;
      await sleep(pause);
    }
  }
}
