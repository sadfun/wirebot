/** What the Bot API server in use lets a bot do: Telegram's own, or one a person runs themselves. */

export function isTelegramCloud(apiRoot: string): boolean {
  try {
    return new URL(apiRoot).hostname === "api.telegram.org";
  } catch {
    return false;
  }
}

/** The largest file a bot may send, in megabytes as Telegram counts them. */
export function uploadLimitMegabytes(apiRoot: string): number {
  return isTelegramCloud(apiRoot) ? 50 : 2_000;
}
