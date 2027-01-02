/**
 * How long a call waits for Telegram. One it refuses with "retry after" is
 * made again once that has passed, so that nothing said is lost to a busy
 * minute; a text it leaves without an answer is given up.
 */
import { setTimeout as sleep } from "node:timers/promises";
import type { Transformer } from "grammy";
import type { InputRichMessage } from "grammy/types";
import type { Logger } from "../../shared/logger.js";

/** A longer wait than this is a ban, not a busy minute. */
const longestWaitSeconds = 300;
const mostTries = 5;
/** Calls that are not worth the wait. */
const passing = new Set([
  // They show a moment, and mean nothing after it.
  "sendMessageDraft",
  "sendRichMessageDraft",
  "sendChatAction",
  // The bot works without its menus, and must not start late for them.
  "setMyCommands",
  "setChatMenuButton",
]);

/** Calls that are answered in a moment, or the connection is dead: what carries a file may take its time. */
const brief = new Set(["getMe", "sendMessage", "sendRichMessage"]);
const answerMs = 30_000;

export const givingUpOnSilence: Transformer = async (call, method, payload, signal) => {
  const { rich_message: message } = payload as { readonly rich_message?: InputRichMessage };
  const isBrief = brief.has(method) && message?.media === undefined;
  const limit = isBrief ? (AbortSignal.timeout(answerMs) as typeof signal) : undefined;
  return await call(method, payload, signal ?? limit);
};

export function waitingOutRateLimits(logger: Logger): Transformer {
  return async (call, method, payload, signal) => {
    for (let attempt = 1; ; attempt += 1) {
      const response = await call(method, payload, signal);
      if (response.ok || passing.has(method) || attempt === mostTries) return response;
      const seconds = response.parameters?.retry_after;
      if (response.error_code !== 429 || seconds === undefined || seconds > longestWaitSeconds) {
        return response;
      }
      logger.debug("Telegram asked to wait", { method, seconds });
      await sleep(seconds * 1_000, undefined, { signal: signal as AbortSignal | undefined });
    }
  };
}
