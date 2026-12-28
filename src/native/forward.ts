/**
 * Passes a request on to a messenger's API and its answer back as they are:
 * the status, the headers but the hop-by-hop ones, and both bodies streamed,
 * so an upload or a download goes through without Wirebot holding it.
 */

/** Headers of one connection, not of the request: each side sets its own; Host comes from the upstream. */
const hopByHop = [
  "connection",
  "expect",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/** Bun's fetch, which can leave an answer encoded as it came. */
interface UpstreamInit extends RequestInit {
  readonly decompress: boolean;
  readonly duplex: "half";
}

/** A request's headers as they go on: without those of its connection. */
export function forwardedHeaders(headers: Headers): Headers {
  const forwarded = new Headers(headers);
  const named = (headers.get("connection") ?? "").split(",").map((name) => name.trim());
  for (const name of [...hopByHop, ...named]) if (name.length > 0) forwarded.delete(name);
  return forwarded;
}

/** Sends `request` to `upstream` with `headers` and `body`, and answers with what comes back. */
export async function forward(
  request: Request,
  upstream: URL,
  headers: Headers,
  body: BodyInit | null,
): Promise<Response> {
  const init: UpstreamInit = {
    method: request.method,
    headers,
    // A GET or HEAD with a body is refused, by fetch and by Slack.
    body: request.method === "GET" || request.method === "HEAD" ? null : body,
    duplex: "half",
    // The client decodes what it asked for, and the length it is told is of the encoded body.
    decompress: false,
    redirect: "manual",
    // A client that goes away ends the upstream call too.
    signal: request.signal,
  };
  let answer: Response;
  try {
    answer = await fetch(upstream, init);
  } catch (error) {
    // Bun's message may name the URL, with Telegram's real token in it; the code says enough.
    const { code = "no answer" } = error as { readonly code?: string };
    return new Response(`Wirebot could not reach ${upstream.host}: ${code}\n`, { status: 502 });
  }
  return new Response(answer.body && unnamed(answer.body, upstream.host), {
    status: answer.status,
    statusText: answer.statusText,
    headers: forwardedHeaders(answer.headers),
  });
}

/**
 * The answer's body as it comes, but an error in it says only which host
 * broke off: Bun prints a body's error with the URL it was fetched from,
 * which holds Telegram's real token.
 */
function unnamed(body: ReadableStream<Uint8Array>, host: string): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch {
        controller.error(new Error(`${host} ended its answer early`));
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
}
