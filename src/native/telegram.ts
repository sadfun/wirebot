/**
 * Telegram's Bot API for agents, at a bare origin: grammY refuses a root that
 * ends in a slash, and Telegraf needs one when the root has a path. A request
 * names the local token where the Bot API has the bot's, in
 * `/bot<token>/<method>` or `/file/bot<token>/<path>`, and goes on to the
 * configured Bot API with the real token in its place and the rest of its
 * path as it is.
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
      if (!isLocalToken(decoded(token), local)) return unauthorized();
      const upstream = new URL(`${apiBase}${file}/bot${botToken}${rest}${url.search}`);
      const answer = await forward(
        request,
        upstream,
        forwardedHeaders(request.headers),
        request.body,
      );
      return withoutRealToken(answer, botToken, local);
    },
  };
}

/** A redirect names the path it was asked for, which holds the real token: the client gets its own. */
function withoutRealToken(answer: Response, botToken: string, local: string): Response {
  const location = answer.headers.get("location");
  if (location === null) return answer;
  const named = location
    .replaceAll(botToken, local)
    .replaceAll(encodeURIComponent(botToken), encodeURIComponent(local));
  answer.headers.set("location", named);
  return answer;
}

/** python-telegram-bot percent-encodes the token's colon in file paths. */
function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function unauthorized(): Response {
  return Response.json(
    { ok: false, error_code: 401, description: "Unauthorized" },
    { status: 401 },
  );
}
