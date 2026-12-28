/**
 * Slack's Web API for agents: `/api/<method>` goes to slack.com, and a
 * file's own paths (`/files-pri/…`, `/files-tmb/…`) to files.slack.com, where
 * a download needs the bot's token too. A client gives the local token where
 * Slack takes one: the `Authorization: Bearer` header, a `token` query
 * parameter, or a `token` field of a form; Bolt sends it in the header and
 * the form at once. Every token a request carries must be the local one. They
 * are all taken out, and the real token goes on in the header alone, where no
 * answer echoes it (api.test returns its arguments).
 */
import type { NativeApi } from "./apis.js";
import { forward, forwardedHeaders } from "./forward.js";
import { isLocalToken, localSlackToken } from "./tokens.js";

const formType = "application/x-www-form-urlencoded";

export function slackApi(botToken: string, port: number): NativeApi {
  const local = localSlackToken(botToken);
  return {
    messenger: "slack",
    port,
    environment: {
      WIREBOT_SLACK_API: `http://127.0.0.1:${port}/api/`,
      WIREBOT_SLACK_TOKEN: local,
    },
    answer: async (request) => {
      const url = new URL(request.url);
      const upstream = upstreamUrl(url);
      if (upstream === undefined) return new Response("Not Found\n", { status: 404 });
      const form = isForm(request) ? new URLSearchParams(await request.text()) : undefined;
      const supplied = [
        ...bearer(request.headers),
        ...url.searchParams.getAll("token"),
        ...(form?.getAll("token") ?? []),
      ];
      if (supplied.length === 0 || !supplied.every((token) => isLocalToken(token, local))) {
        return invalidAuth(url);
      }

      withoutToken(upstream.searchParams);
      const headers = forwardedHeaders(request.headers);
      headers.set("authorization", `Bearer ${botToken}`);
      if (form === undefined) return await forward(request, upstream, headers, request.body);
      withoutToken(form);
      headers.delete("content-length");
      return await forward(request, upstream, headers, form.toString());
    },
  };
}

function upstreamUrl(url: URL): URL | undefined {
  const { pathname, search } = url;
  if (pathname.startsWith("/api/")) return new URL(`https://slack.com${pathname}${search}`);
  if (pathname.startsWith("/files-pri/") || pathname.startsWith("/files-tmb/")) {
    return new URL(`https://files.slack.com${pathname}${search}`);
  }
  return undefined;
}

/** Deleting writes the parameters out again, so only where there is a token to take out. */
function withoutToken(parameters: URLSearchParams): void {
  if (parameters.has("token")) parameters.delete("token");
}

function isForm(request: Request): boolean {
  return (request.headers.get("content-type") ?? "").toLowerCase().startsWith(formType);
}

/** The header's token; a header that is not a bearer one counts as a wrong token. */
function bearer(headers: Headers): readonly string[] {
  const header = headers.get("authorization");
  if (header === null) return [];
  return [/^Bearer\s+(.*)$/iu.exec(header)?.[1] ?? header];
}

/**
 * Slack answers a wrong token with 200 and `ok: false`; @slack/web-api takes
 * any other status of its API for a fault of the network and tries again for
 * half an hour. A file is not on its API, and a wrong token there is a 401.
 */
function invalidAuth(url: URL): Response {
  const status = url.pathname.startsWith("/api/") ? 200 : 401;
  return Response.json({ ok: false, error: "invalid_auth" }, { status });
}
