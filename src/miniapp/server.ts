/** The web app's HTTP server: its page to anyone, its calls (calls.ts) to an owner who signed in. */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ZodError, z } from "zod";
import type { TelegramPlace } from "../channels/telegram/place.js";
import {
  telegramConversationKey,
  telegramDeliveryTarget,
} from "../channels/telegram/references.js";
import { BridgeError } from "../shared/errors.js";
import { validateTelegramInitData } from "./auth.js";
import { type AppPrincipal, type BrowserAuth, sessionLifetimeMs } from "./browser-auth.js";
import { type WebCallsOptions, webCalls } from "./calls.js";

const MAX_REQUEST_BYTES = 128 * 1_024;
const MAX_AUTH_AGE_SECONDS = 60 * 60;
/** How long the answers under way have when the server stops. */
const lastAnswersMs = 1_000;

/** The files of the app as built, by their addresses. */
const assets = {
  page: ["index.html", "text/html; charset=utf-8"],
  "/miniapp/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/miniapp/app.css": ["app.css", "text/css; charset=utf-8"],
  "/favicon.ico": ["favicon.ico", "image/x-icon"],
} as const;
/** Every address of the page itself, which alone knows its tabs: in a browser, and where Telegram opens it. */
const pagePattern = /^\/(?:app(?:\/.*)?|miniapp\/?)?$/u;

const securityHeaders = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self' https://telegram.org; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: https:; frame-ancestors https://web.telegram.org https://*.telegram.org",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

/** The status of an error by its code. Any other is an agent's refusal or failure, 422: its own words say why. */
const errorStatus: Readonly<Record<string, number>> = {
  INVALID: 400,
  MINIAPP_UNAUTHORIZED: 401,
  MINIAPP_FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  TOO_LARGE: 413,
  WRONG_TYPE: 415,
};

export interface MiniAppServerOptions extends WebCallsOptions {
  readonly host: string;
  readonly port: number;
  readonly browserAuth: BrowserAuth;
  /** The bot whose button opens the Mini App. */
  readonly telegramBotToken: string | undefined;
  readonly assetDirectory?: string;
}

/** A call as the server makes it: what came is not checked yet, which each call does itself. */
type Call = (person: AppPrincipal, input: unknown) => unknown;

export class MiniAppServer {
  readonly #options: MiniAppServerOptions;
  readonly #calls: ReadonlyMap<string, Call>;
  /** Each file in memory: a build never changes while the process runs. */
  readonly #assets = new Map<
    string,
    { readonly contents: Uint8Array<ArrayBuffer>; readonly type: string }
  >();
  #server: ReturnType<typeof Bun.serve> | undefined;

  public constructor(options: MiniAppServerOptions) {
    this.#options = options;
    this.#calls = new Map(Object.entries(webCalls(options)) as [string, Call][]);
  }

  public async start(): Promise<URL> {
    const { host, port, logger, assetDirectory } = this.#options;
    const directory =
      assetDirectory ?? fileURLToPath(new URL("../../dist/miniapp/public", import.meta.url));
    for (const [path, [name, type]] of Object.entries(assets)) {
      this.#assets.set(path, { contents: await readFile(join(directory, name)), type });
    }
    const server = Bun.serve({
      hostname: host,
      port,
      // The last resort; a body over the limit itself is refused in words.
      maxRequestBodySize: 2 * MAX_REQUEST_BYTES,
      // The most there is: an answer may wait for an agent to start, or for a messenger's list of people.
      idleTimeout: 255,
      fetch: async (request) => {
        // Who names no host, as a plain health check may, sends a path alone.
        const path = URL.parse(request.url, "http://localhost")?.pathname ?? "";
        try {
          return await this.answer(request, path);
        } catch (error) {
          logger.error("Mini App request failed", error, { method: request.method, path });
          return refusal(error);
        }
      },
    });
    this.#server = server;
    logger.info("Wirebot HTTP server listening", { host, port: server.port });
    return server.url;
  }

  public async stop(): Promise<void> {
    // An open page asks again on the connection it has, which alone would never end.
    const cut = setTimeout(() => void this.#server?.stop(true), lastAnswersMs);
    await this.#server?.stop();
    clearTimeout(cut);
  }

  private async answer(request: Request, path: string): Promise<Response> {
    const { browserAuth, controller } = this.#options;
    // The auto-updater waits for `busy` to stay false before recreating the container.
    if (path === "/healthz") return json({ ok: true, busy: controller.busy });
    if (!path.startsWith("/api/")) return this.file(request.method, path);

    if (request.method !== "POST") return methodNotAllowed("POST");
    const name = path.slice("/api/".length);
    if (name === "login") {
      requireOwnPage(request);
      const { token } = z.strictObject({ token: z.string() }).parse(await inputOf(request));
      const session = browserAuth.exchange(token);
      browserAuth.revoke(sessionOf(request));
      return json(null, 200, sessionCookie(session, sessionLifetimeMs / 1_000));
    }
    if (name === "logout") {
      requireOwnPage(request);
      browserAuth.revoke(sessionOf(request));
      return json(null, 200, sessionCookie("", 0));
    }
    const person = this.authenticate(request);
    // After the sign-in, so that nobody else learns which calls there are.
    const call = this.#calls.get(name);
    if (call === undefined) return json({ error: "Not found" }, 404);
    return json(await call(person, await inputOf(request)));
  }

  private file(method: string, path: string): Response {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
    const asset = this.#assets.get(pagePattern.test(path) ? "page" : path);
    if (asset === undefined) return json({ error: "Not found" }, 404);
    const headers = {
      ...securityHeaders,
      "Cache-Control": "no-cache",
      "Content-Type": asset.type,
    };
    return new Response(asset.contents, { headers });
  }

  private authenticate(request: Request): AppPrincipal {
    const { browserAuth, telegramBotToken } = this.#options;
    const authorization = request.headers.get("authorization");
    if (authorization === null) {
      requireOwnPage(request);
      return browserAuth.authenticate(sessionOf(request));
    }
    if (telegramBotToken === undefined || !authorization.toLowerCase().startsWith("tma ")) {
      throw new BridgeError("Invalid authorization", "MINIAPP_UNAUTHORIZED");
    }
    const user = validateTelegramInitData(authorization.slice(4), {
      botToken: telegramBotToken,
      maxAgeSeconds: MAX_AUTH_AGE_SECONDS,
    });
    const person = telegramPerson(user.id);
    browserAuth.requireOwner(person);
    return person;
  }
}

/**
 * A custom header requires a CORS preflight. This server never grants CORS,
 * so another site cannot exchange credentials or mutate a cookie session.
 */
function requireOwnPage({ headers }: Request): void {
  if (headers.get("x-wirebot-request") !== "1" || headers.get("sec-fetch-site") === "cross-site") {
    throw new BridgeError("Open Wirebot to continue", "MINIAPP_UNAUTHORIZED");
  }
}

function sessionOf({ headers }: Request): string {
  const cookies = headers.get("cookie") ?? "";
  return /(?:^|;)\s*__Host-wirebot_session=([^;]*)/u.exec(cookies)?.[1]?.trim() ?? "";
}

function sessionCookie(token: string, seconds: number): Readonly<Record<string, string>> {
  return {
    "Set-Cookie": `__Host-wirebot_session=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${seconds}`,
  };
}

async function inputOf(request: Request): Promise<unknown> {
  const type = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (type !== "application/json") {
    throw new BridgeError("Content-Type must be application/json", "WRONG_TYPE");
  }
  const body = await request.text();
  if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) {
    throw new BridgeError("Request body is too large", "TOO_LARGE");
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new BridgeError("Invalid JSON body", "INVALID");
  }
}

function json(
  value: unknown,
  status = 200,
  headers: Readonly<Record<string, string>> = {},
): Response {
  return Response.json(value ?? null, { status, headers: { ...securityHeaders, ...headers } });
}

function methodNotAllowed(allowed: string): Response {
  return json({ error: "Method not allowed" }, 405, { Allow: allowed });
}

function refusal(error: unknown): Response {
  if (error instanceof ZodError) {
    const issues: ValidationIssue[] = error.issues.map(({ path, message }) => ({ path, message }));
    return json({ error: "Invalid request", issues }, 400);
  }
  if (!(error instanceof BridgeError)) return json({ error: "Internal server error" }, 500);
  const { message, code = "" } = error;
  const status = errorStatus[code] ?? 422;
  return json(
    { error: message, code },
    status,
    status === 401 ? { "WWW-Authenticate": "tma" } : {},
  );
}

function telegramPerson(userId: number): AppPrincipal {
  // A person's own chat with the bot has the person's id.
  const place: TelegramPlace = { chatId: userId, destination: { kind: "chat" } };
  return {
    owner: { provider: "telegram", resource: "user", id: String(userId) },
    conversation: {
      provider: "telegram",
      resource: "conversation",
      id: telegramConversationKey(place),
    },
    deliveryTarget: telegramDeliveryTarget(place),
  };
}

/** A rejected field, as the Mini App shows it beside the field. */
export interface ValidationIssue {
  readonly path: readonly PropertyKey[];
  readonly message: string;
}
