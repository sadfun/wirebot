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
/** The tokens of the bots this one manages, and who may use them: other workspaces' bots are among them. */
const ofManagedBots = /managedbot/iu;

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
      if (ofManagedBots.test(decoded(rest))) return notForAgents();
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

function notForAgents(): Response {
  const description = "Forbidden: Wirebot keeps the bots that this one manages to itself";
  return Response.json({ ok: false, error_code: 403, description }, { status: 403 });
}

function unauthorized(): Response {
  return Response.json(
    { ok: false, error_code: 401, description: "Unauthorized" },
    { status: 401 },
  );
}
