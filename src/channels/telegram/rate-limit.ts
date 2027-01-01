/**
 * Waiting out Telegram's rate limits: a call it refuses with "retry after" is
 * made again once that has passed, so that nothing said is lost to a busy
 * minute.
 */
import { setTimeout as sleep } from "node:timers/promises";
import type { Transformer } from "grammy";
import type { Logger } from "../../shared/logger.js";

/** A longer wait than this is a ban, not a busy minute. */
const longestWaitSeconds = 300;
const mostTries = 5;
/** Calls that are not worth the wait. */
const passing = new Set([
  // The runner waits by itself.
  "getUpdates",
  // The core asks again by itself whether work may go on.
  "getChatMember",
  // They show a moment, and mean nothing after it.
  "sendMessageDraft",
  "sendRichMessageDraft",
  "sendChatAction",
  // The bot works without its menus, and must not start late for them.
  "getMyCommands",
  "setMyCommands",
  "deleteMyCommands",
  "setChatMenuButton",
]);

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
      await sleep(seconds * 1_000);
    }
  };
}
