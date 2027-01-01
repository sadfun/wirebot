/**
 * Telegram's Bot API for agents, at a bare origin: grammY refuses a root that
 * ends in a slash, and Telegraf needs one when the root has a path. A request
 * names the local token where the Bot API has the bot's, in
 * `/bot<token>/<method>` or `/file/bot<token>/<path>`, and goes on to the
 * configured Bot API with the real token in its place and the rest of its
 * path as it is. The menu button is kept from agents: its address holds the
 * key to the settings (`miniAppKey`).
 */
import type { NativeApi } from "./apis.js";
import { forward, forwardedHeaders } from "./forward.js";
import { isLocalToken, localTelegramToken } from "./tokens.js";

const route = /^(\/file)?\/bot([^/]*)(.*)$/su;

export function telegramApi(botToken: string, apiBase: string, port: number): NativeApi {
  const local = localTelegramToken(botToken);
  return {
    messenger: "telegram",
    port,
    environment: {
      WIREBOT_TELEGRAM_API: `http://127.0.0.1:${port}`,
      WIREBOT_TELEGRAM_TOKEN: local,
    },
    answer: async (request) => {
      const url = new URL(request.url);
      const match = route.exec(url.pathname);
      if (match === null) return new Response("Not Found\n", { status: 404 });
      const [, file = "", token = "", rest = ""] = match;
      if (!isLocalToken(decoded(token), local)) return refused(401, "Unauthorized");
      if (file === "" && isOnMenuButton(rest)) {
        return refused(403, "Forbidden: the menu button is Wirebot's own");
      }
      const upstream = new URL(`${apiBase}${file}/bot${botToken}${rest}${url.search}`);
      const answer = await forward(
        request,
        upstream,
        forwardedHeaders(request.headers),
        request.body,
      );
      return answer.headers.has("location") ? await notFollowed(answer, upstream) : answer;
    },
  };
}

/**
 * A redirect names the URL it was asked for, real token and all, in its
 * Location and often in its page too, and a client with only the local
 * token could not follow it: it is not passed on.
 */
async function notFollowed(answer: Response, upstream: URL): Promise<Response> {
  // A page that broke off already cannot be cancelled, and its error names that URL.
  await answer.body?.cancel().catch(() => undefined);
  const description = `Bad Gateway: the Bot API at ${upstream.host} redirects, which Wirebot does not follow; set TELEGRAM_API_BASE to where it leads`;
  return Response.json({ ok: false, error_code: 502, description }, { status: 502 });
}

/** python-telegram-bot percent-encodes the token's colon in file paths. */
function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Whether a path names getChatMenuButton or setChatMenuButton: the Bot API reads a method in any case, and escaped. */
function isOnMenuButton(path: string): boolean {
  const read = path.replaceAll(/%([0-9a-f]{2})/giu, (_, code: string) =>
    String.fromCharCode(Number.parseInt(code, 16)),
  );
  return /chatmenubutton/iu.test(read);
}

function refused(code: number, description: string): Response {
  return Response.json({ ok: false, error_code: code, description }, { status: code });
}
