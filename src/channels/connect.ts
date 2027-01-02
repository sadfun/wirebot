import { setTimeout as sleep } from "node:timers/promises";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";

const firstPauseMs = 1_000;
const longestPauseMs = 60_000;
/** One held for longer than a client's own tries take was heard: what broke it is new trouble, not more of the last. */
const heldMs = 15_000;

/**
 * Ask a messenger until it answers: the network may come up later than
 * Wirebot. A refusal is an answer too, and is thrown.
 */
export async function untilAnswered<T>(
  ask: () => Promise<T>,
  isRefusal: (error: unknown) => boolean,
  ending: AbortSignal,
  logger: Logger,
): Promise<T> {
  for (let pauseMs = firstPauseMs; ; pauseMs = Math.min(2 * pauseMs, longestPauseMs)) {
    const asked = performance.now();
    try {
      const answer = await ask();
      ending.throwIfAborted();
      return answer;
    } catch (error) {
      ending.throwIfAborted();
      if (isRefusal(error)) throw error;
      if (performance.now() - asked > heldMs) pauseMs = firstPauseMs;
      logger.warn("The messenger does not answer; it is asked again after a pause", {
        error: errorMessage(error),
        pauseMs,
      });
    }
    await sleep(pauseMs, undefined, { signal: ending });
  }
}
