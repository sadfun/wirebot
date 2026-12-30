import { access, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ZodError, z } from "zod";
import { SkillBrowserError } from "../agents/skill-browser.js";
import { webCreateSchema, webUpdateSchema } from "../automations/operations.js";
import { RecurrenceError } from "../automations/rule.js";
import { ScheduleError, type Schedules } from "../automations/schedules.js";
import type { TelegramPlace } from "../channels/telegram/place.js";
import {
  telegramConversationKey,
  telegramDeliveryTarget,
} from "../channels/telegram/references.js";
import { BridgeError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { mainWorkspaceId, workspaceChangesSchema } from "../workspaces/store.js";
import type { IsolationView, Workspaces, WorkspaceView } from "../workspaces/workspaces.js";
import { type TelegramInitDataUser, validateTelegramInitData } from "./auth.js";
import { type AppPrincipal, sessionLifetimeMs } from "./browser-auth.js";
import type { MiniAppController } from "./controller.js";

const MAX_REQUEST_BYTES = 128 * 1_024;
const MAX_AUTH_AGE_SECONDS = 60 * 60;
/** How long the answers under way have when the server stops. */
const lastAnswersMs = 1_000;
const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

type StaticAsset = readonly ["index.html" | "app.js" | "app.css" | "favicon.ico", string];

const htmlAsset: StaticAsset = ["index.html", "text/html; charset=utf-8"];
const staticAssets = new Map<string, StaticAsset>([
  ["/", htmlAsset],
  ["/app", htmlAsset],
  ["/app/", htmlAsset],
  ["/favicon.ico", ["favicon.ico", "image/x-icon"]],
  ["/miniapp", htmlAsset],
  ["/miniapp/", htmlAsset],
  ["/miniapp/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/miniapp/app.css", ["app.css", "text/css; charset=utf-8"]],
]);
const scheduleErrorStatus: Readonly<Record<ScheduleError["code"], number>> = {
  invalid: 400,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
};
/** Browser deep links: a tab, optionally with a Settings page (or a workspace's), skill name, or schedule id. */
const appRoutePattern =
  /^\/app\/(?:settings(?:\/[a-z-]+|\/workspaces\/[a-z0-9-]+)?|skills(?:\/[^/]+)?|schedules(?:\/[^/]+)?|usage)\/?$/u;

function staticAssetFor(pathname: string): StaticAsset | undefined {
  return staticAssets.get(pathname) ?? (appRoutePattern.test(pathname) ? htmlAsset : undefined);
}

export interface MiniAppServerOptions {
  readonly host: string;
  readonly port: number;
  readonly workspaces: MiniAppWorkspaces;
  readonly logger: Logger;
  readonly assetDirectory?: string;
}

/** What the web app shows and changes of a workspace that runs. */
export interface MiniAppWorkspace {
  readonly controller: MiniAppController;
  readonly schedules: Pick<Schedules, "list" | "create" | "update" | "delete">;
}

export type MiniAppWorkspaces = Omit<
  Workspaces,
  "running" | "load" | "start" | "stop" | "announce"
> & {
  running(id: string): Promise<MiniAppWorkspace | undefined>;
};

/** The workspaces as a person sees them: all of them, for an admin of the main one's bots. */
export interface WorkspacesView {
  /** The workspace whose bot the person came by. */
  readonly own: string;
  /** The person may change them, and look into each. */
  readonly manages: boolean;
  readonly isolation: IsolationView;
  readonly workspaces: readonly WorkspaceView[];
}

/** The workspace a request is about, and whether it is the one whose bot the person came by. */
interface OpenedWorkspace extends MiniAppWorkspace {
  readonly isOwn: boolean;
}

export class MiniAppServer {
  private readonly options: MiniAppServerOptions;
  readonly #server: Server;
  readonly #assetDirectory: string;
  readonly #assetCache = new Map<string, Buffer>();
  #started = false;

  public constructor(options: MiniAppServerOptions) {
    this.options = options;
    this.#assetDirectory =
      options.assetDirectory ??
      fileURLToPath(new URL("../../dist/miniapp/public", import.meta.url));
    this.#server = createServer((request, response) => {
      void this.handle(request, response).catch((error: unknown) => {
        this.options.logger.error("Mini App request failed", error, {
          method: request.method,
          path: new URL(request.url ?? "/", "http://localhost").pathname,
        });
        if (!response.headersSent) this.handleError(response, error);
        else response.destroy();
      });
    });
  }

  public async start(): Promise<URL> {
    if (this.#started) return this.serverUrl();
    await Promise.all([
      access(join(this.#assetDirectory, "index.html")),
      access(join(this.#assetDirectory, "app.js")),
      access(join(this.#assetDirectory, "app.css")),
      access(join(this.#assetDirectory, "favicon.ico")),
    ]);
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.#server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        this.#server.off("error", onError);
        resolve();
      };
      this.#server.once("error", onError);
      this.#server.once("listening", onListening);
      this.#server.listen(this.options.port, this.options.host);
    });
    this.#started = true;
    this.options.logger.info("Wirebot HTTP server listening", {
      host: this.options.host,
      port: this.serverUrl().port,
    });
    return this.serverUrl();
  }

  private serverUrl(): URL {
    const address = this.#server.address();
    if (address === null || typeof address === "string")
      throw new Error("HTTP server is not listening");
    const host = address.address.includes(":") ? `[${address.address}]` : address.address;
    return new URL(`http://${host}:${address.port}`);
  }

  public async stop(): Promise<void> {
    if (!this.#started) return;
    const closed = new Promise<void>((resolve, reject) => {
      this.#server.close((error) => {
        if (error === undefined) resolve();
        else reject(error);
      });
    });
    // An open page asks again on the connection it has, which alone would never end.
    const cut = setTimeout(() => this.#server.closeAllConnections(), lastAnswersMs);
    this.#server.closeIdleConnections();
    await closed.finally(() => clearTimeout(cut));
    this.#started = false;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.setSecurityHeaders(response);
    const url = new URL(request.url ?? "/", "http://localhost");

    if (request.method === "GET" && url.pathname === "/healthz") {
      // The auto-updater waits for `busy` to stay false before recreating the container.
      this.sendJson(response, 200, { ok: true, busy: this.options.workspaces.busy });
      return;
    }

    if (!url.pathname.startsWith("/api/")) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        this.sendError(response, 405, "Method not allowed");
        return;
      }

      const asset = staticAssetFor(url.pathname);
      if (asset !== undefined) {
        await this.sendAsset(response, request.method, asset[0], asset[1]);
        return;
      }

      this.sendError(response, 404, "Not found");
      return;
    }

    this.refuseWhileEnding();
    if (url.pathname === "/api/auth/exchange") {
      this.requireBrowserRequest(request);
      if (request.method !== "POST") {
        this.methodNotAllowed(response, "POST");
        return;
      }
      const { token } = z
        .strictObject({ token: z.string().max(128) })
        .parse(await this.readJson(request));
      const session = await this.options.workspaces.browserAuth.exchange(token);
      this.options.workspaces.browserAuth.revoke(this.sessionCookie(request));
      this.setSessionCookie(response, session);
      this.sendJson(response, 200, { authenticated: true });
      return;
    }

    if (url.pathname === "/api/auth/logout") {
      this.requireBrowserRequest(request);
      if (request.method !== "POST") {
        this.methodNotAllowed(response, "POST");
        return;
      }
      this.options.workspaces.browserAuth.revoke(this.sessionCookie(request));
      this.setSessionCookie(response, "");
      this.sendJson(response, 200, { authenticated: false });
      return;
    }

    const scope = await this.authenticate(request);

    if (url.pathname === "/api/auth/session") {
      if (request.method !== "GET") {
        this.methodNotAllowed(response, "GET");
        return;
      }
      this.sendJson(response, 200, { provider: scope.owner.provider });
      return;
    }

    if (url.pathname === "/api/workspaces" || url.pathname.startsWith("/api/workspaces/")) {
      await this.handleWorkspaces(request, response, scope, url.pathname);
      return;
    }

    if (url.pathname === "/api/isolation") {
      if (request.method === "PUT") {
        requireManager(scope);
        const { on } = z.strictObject({ on: z.boolean() }).parse(await this.readJson(request));
        await this.options.workspaces.setIsolated(on);
        this.sendJson(response, 200, this.workspacesView(scope));
        return;
      }
      this.methodNotAllowed(response, "PUT");
      return;
    }

    const opened = await this.workspaceFor(request, scope);
    const { controller } = opened;

    if (url.pathname === "/api/settings") {
      if (request.method === "GET") {
        this.sendJson(response, 200, await controller.view());
        return;
      }
      if (request.method === "PUT") {
        await controller.updateWirebot(await this.readJson(request));
        this.sendJson(response, 200, await controller.view());
        return;
      }
      this.methodNotAllowed(response, "GET, PUT");
      return;
    }

    if (url.pathname === "/api/settings/field") {
      if (request.method === "PUT") {
        this.sendJson(response, 200, await controller.setField(await this.readJson(request)));
        return;
      }
      this.methodNotAllowed(response, "PUT");
      return;
    }

    if (url.pathname === "/api/skills") {
      if (request.method === "GET") {
        this.sendJson(response, 200, { skills: await controller.skills() });
        return;
      }
      this.methodNotAllowed(response, "GET");
      return;
    }

    if (url.pathname === "/api/skills/resource") {
      if (request.method === "GET") {
        const skill = url.searchParams.get("skill");
        if (skill === null || skill.length === 0) {
          throw new HttpError(400, "A skill name is required.");
        }
        const path = url.searchParams.get("path") ?? "";
        this.sendJson(response, 200, await controller.skillResource(skill, path));
        return;
      }
      this.methodNotAllowed(response, "GET");
      return;
    }

    if (url.pathname === "/api/usage") {
      if (request.method === "GET") {
        this.sendJson(response, 200, { agents: await controller.usage() });
        return;
      }
      this.methodNotAllowed(response, "GET");
      return;
    }

    if (url.pathname === "/api/schedules" || url.pathname.startsWith("/api/schedules/")) {
      await this.handleSchedules(request, response, scope, opened, url.pathname);
      return;
    }

    if (url.pathname === "/api/agents/restart") {
      if (request.method === "POST") {
        // Agents restart once their running turns finish, which can outlast a request.
        void controller.restartAgents().catch((error: unknown) => {
          this.options.logger.error("Restarting the providers failed", error);
        });
        this.sendJson(response, 202, { restarting: true });
        return;
      }
      this.methodNotAllowed(response, "POST");
      return;
    }

    this.sendError(response, 404, "Not found");
  }

  /** The schedules of every chat; one made here speaks in the person's own chat with the bot. */
  private async handleSchedules(
    request: IncomingMessage,
    response: ServerResponse,
    scope: AppPrincipal,
    { schedules, isOwn }: OpenedWorkspace,
    pathname: string,
  ): Promise<void> {
    // An admin of all workspaces need not be one of the people this one's bots know.
    const asker = isOwn ? scope.owner : "admin";
    if (pathname === "/api/schedules") {
      if (request.method === "GET") {
        this.sendJson(response, 200, { schedules: await schedules.list(asker) });
        return;
      }
      if (request.method === "POST") {
        if (!isOwn) {
          throw new HttpError(403, "Ask this workspace's own bot: a schedule speaks in its chat.");
        }
        const { idempotency_key: attempt, ...input } = webCreateSchema.parse(
          await this.readJson(request),
        );
        this.sendJson(response, 201, { schedule: await schedules.create(input, scope, attempt) });
        return;
      }
      this.methodNotAllowed(response, "GET, POST");
      return;
    }

    const id = scheduleIdFromPath(pathname);
    if (request.method === "PATCH") {
      const { expected_revision: revision, ...changes } = webUpdateSchema.parse(
        await this.readJson(request),
      );
      const schedule = await schedules.update(asker, id, changes, revision);
      this.sendJson(response, 200, { schedule });
      return;
    }
    if (request.method === "DELETE") {
      await schedules.delete(asker, id);
      this.sendJson(response, 200, { deleted: true, id });
      return;
    }
    this.methodNotAllowed(response, "PATCH, DELETE");
  }

  /** Which workspaces there are; an admin of the main one's bots makes, changes and deletes them. */
  private async handleWorkspaces(
    request: IncomingMessage,
    response: ServerResponse,
    scope: AppPrincipal,
    pathname: string,
  ): Promise<void> {
    const { workspaces } = this.options;
    if (pathname === "/api/workspaces") {
      if (request.method === "GET") {
        this.sendJson(response, 200, this.workspacesView(scope));
        return;
      }
      if (request.method === "POST") {
        requireManager(scope);
        const changes = workspaceChangesSchema.parse(await this.readJson(request));
        const id = await workspaces.create(changes);
        this.sendJson(response, 201, { id, ...this.workspacesView(scope) });
        return;
      }
      this.methodNotAllowed(response, "GET, POST");
      return;
    }

    requireManager(scope);
    const [id = "", action, ...rest] = pathname.slice("/api/workspaces/".length).split("/");
    const { name } = workspaces.get(id);
    if (rest.length > 0) throw new HttpError(404, "Not found");
    if (action === "telegram-bot") {
      if (request.method !== "POST") {
        this.methodNotAllowed(response, "POST");
        return;
      }
      this.sendJson(response, 200, { url: await workspaces.newBotLink(name) });
      return;
    }
    if (action === "settings") {
      if (request.method !== "PUT") {
        this.methodNotAllowed(response, "PUT");
        return;
      }
      // Answered without its settings, for which its providers would have to start.
      const { controller } = await this.workspace(id);
      await controller.updateWirebot(await this.readJson(request));
      this.sendJson(response, 200, this.workspacesView(scope));
      return;
    }
    if (action !== undefined) throw new HttpError(404, "Not found");
    if (request.method === "PATCH") {
      await workspaces.update(id, workspaceChangesSchema.parse(await this.readJson(request)));
    } else if (request.method === "DELETE") {
      await workspaces.delete(id);
    } else {
      this.methodNotAllowed(response, "PATCH, DELETE");
      return;
    }
    this.sendJson(response, 200, this.workspacesView(scope));
  }

  /** Wirebot restarts, perhaps for a change of who may see this: from then on that is for its next start to say. */
  private refuseWhileEnding(): void {
    if (!this.options.workspaces.isEnding) return;
    throw new BridgeError("Wirebot restarts. Open this page again from the bot.", "RESTARTING");
  }

  private workspacesView(scope: AppPrincipal): WorkspacesView {
    this.refuseWhileEnding();
    const { workspaces } = this.options;
    const manages = isManager(scope);
    const all = workspaces.list();
    return {
      own: scope.workspace,
      manages,
      isolation: workspaces.isolation,
      workspaces: manages ? all : all.filter(({ id }) => id === scope.workspace),
    };
  }

  /** The workspace a request is about: the person's own, unless they manage all and name another. */
  private async workspaceFor(
    request: IncomingMessage,
    scope: AppPrincipal,
  ): Promise<OpenedWorkspace> {
    const named = request.headers["x-wirebot-workspace"];
    const id = typeof named === "string" ? named : scope.workspace;
    const isOwn = id === scope.workspace;
    if (!isOwn) requireManager(scope);
    const { controller, schedules } = await this.workspace(id);
    return { controller, schedules, isOwn };
  }

  private async workspace(id: string): Promise<MiniAppWorkspace> {
    const { workspaces } = this.options;
    const workspace = await workspaces.running(id);
    if (workspace !== undefined) return workspace;
    const { state, problem = "This workspace is still starting. Try again soon." } =
      workspaces.get(id);
    throw new HttpError(503, state === "idle" ? "This workspace has no bot yet." : problem);
  }

  private async authenticate(request: IncomingMessage): Promise<AppPrincipal> {
    const { workspaces } = this.options;
    const authorization = request.headers.authorization;
    if (authorization !== undefined) {
      if (!authorization.toLowerCase().startsWith("tma ")) {
        throw new BridgeError("Invalid authorization", "MINIAPP_UNAUTHORIZED");
      }
      const scope = telegramScope(
        validateTelegramInitData(authorization.slice(4), {
          bots: workspaces.miniAppBots(),
          maxAgeSeconds: MAX_AUTH_AGE_SECONDS,
        }),
      );
      await workspaces.browserAuth.requireAdmin(scope);
      return scope;
    }
    this.requireBrowserRequest(request);
    return await workspaces.browserAuth.authenticate(this.sessionCookie(request));
  }

  private requireBrowserRequest(request: IncomingMessage): void {
    // A custom header requires a CORS preflight. This server never grants CORS,
    // so another site cannot exchange credentials or mutate a cookie session.
    if (
      request.headers["x-wirebot-request"] !== "1" ||
      request.headers["sec-fetch-site"] === "cross-site"
    ) {
      throw new BridgeError("Open Wirebot to continue", "MINIAPP_UNAUTHORIZED");
    }
  }

  private sessionCookie(request: IncomingMessage): string {
    const prefix = "__Host-wirebot_session=";
    return (
      request.headers.cookie
        ?.split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith(prefix))
        ?.slice(prefix.length) ?? ""
    );
  }

  private setSessionCookie(response: ServerResponse, token: string): void {
    response.setHeader(
      "Set-Cookie",
      `__Host-wirebot_session=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${token === "" ? 0 : sessionLifetimeMs / 1_000}`,
    );
  }

  private methodNotAllowed(response: ServerResponse, allow: string): void {
    response.setHeader("Allow", allow);
    this.sendError(response, 405, "Method not allowed");
  }

  private async readJson(request: IncomingMessage): Promise<unknown> {
    const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
    if (contentType !== "application/json") {
      throw new HttpError(415, "Content-Type must be application/json");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += buffer.byteLength;
      if (size > MAX_REQUEST_BYTES) throw new HttpError(413, "Request body is too large");
      chunks.push(buffer);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new HttpError(400, "Invalid JSON body");
    }
  }

  private async sendAsset(
    response: ServerResponse,
    method: string,
    name: "index.html" | "app.js" | "app.css" | "favicon.ico",
    contentType: string,
  ): Promise<void> {
    // Build outputs never change while the process runs; serve them from memory.
    let contents = this.#assetCache.get(name);
    if (contents === undefined) {
      contents = await readFile(join(this.#assetDirectory, name));
      this.#assetCache.set(name, contents);
    }
    response.writeHead(200, {
      "Cache-Control": "no-cache",
      "Content-Length": String(contents.byteLength),
      "Content-Type": contentType,
    });
    if (method === "HEAD") response.end();
    else response.end(contents);
  }

  private setSecurityHeaders(response: ServerResponse): void {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self' https://telegram.org; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: https:; frame-ancestors https://web.telegram.org https://*.telegram.org",
    );
    response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
  }

  private sendJson(response: ServerResponse, status: number, value: unknown): void {
    const body = Buffer.from(JSON.stringify(value));
    response.writeHead(status, {
      "Content-Length": String(body.byteLength),
      "Content-Type": JSON_CONTENT_TYPE,
    });
    response.end(body);
  }

  private sendError(response: ServerResponse, status: number, message: string): void {
    this.sendJson(response, status, { error: message });
  }

  private handleError(response: ServerResponse, error: unknown): void {
    if (error instanceof HttpError) {
      this.sendError(response, error.status, error.message);
      return;
    }
    if (error instanceof SkillBrowserError) {
      const status = error.code === "forbidden" ? 403 : error.code === "not_found" ? 404 : 413;
      this.sendError(response, status, error.message);
      return;
    }
    if (error instanceof ZodError) {
      this.sendJson(response, 400, {
        error: "Invalid request",
        issues: normalizeZodIssues(error),
      });
      return;
    }
    if (error instanceof RecurrenceError) {
      this.sendError(response, 400, error.message);
      return;
    }
    if (error instanceof ScheduleError) {
      this.sendError(response, scheduleErrorStatus[error.code], error.message);
      return;
    }
    if (error instanceof BridgeError) {
      if (error.code === "MINIAPP_UNAUTHORIZED") {
        response.setHeader("WWW-Authenticate", "tma");
        this.sendJson(response, 401, { error: error.message, code: error.code });
        return;
      }
      if (error.code === "MINIAPP_FORBIDDEN") {
        this.sendJson(response, 403, { error: error.message, code: error.code });
        return;
      }
      if (error.code === "RESTARTING") {
        this.sendJson(response, 503, { error: error.message, code: error.code });
        return;
      }
      if (error.code === "SKILL_NOT_FOUND" || error.code === "NO_WORKSPACE") {
        this.sendError(response, 404, error.message);
        return;
      }
      // The agent refused a value or failed; its own words say why.
      this.sendError(response, 422, error.message);
      return;
    }
    this.sendError(response, 500, "Internal server error");
  }
}

/** The people of the main workspace's bots run this Wirebot: the others are theirs to change. */
function isManager(scope: AppPrincipal): boolean {
  return scope.workspace === mainWorkspaceId;
}

function requireManager(scope: AppPrincipal): void {
  if (isManager(scope)) return;
  throw new HttpError(403, "Open Wirebot from the main workspace's bot to do this.");
}

function telegramScope({ id: userId, workspace }: TelegramInitDataUser): AppPrincipal {
  // A person's own chat with the bot has the person's id.
  const place: TelegramPlace = { chatId: userId, destination: { kind: "chat" } };
  return {
    workspace,
    owner: { provider: "telegram", resource: "user", id: String(userId) },
    conversation: {
      provider: "telegram",
      resource: "conversation",
      id: telegramConversationKey(place),
    },
    deliveryTarget: telegramDeliveryTarget(place),
  };
}

function scheduleIdFromPath(pathname: string): string {
  const encoded = pathname.slice("/api/schedules/".length);
  if (encoded.length === 0 || encoded.includes("/")) {
    throw new HttpError(404, "Schedule not found");
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    throw new HttpError(400, "Invalid schedule ID");
  }
  return z.string().trim().min(1).max(256).parse(decoded);
}

/** A rejected field, as the Mini App shows it beside the field. */
export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

function normalizeZodIssues(error: ZodError): ValidationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.map((segment) => String(segment)).join("."),
    message: issue.message,
  }));
}

class HttpError extends Error {
  public readonly status: number;

  public constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "HttpError";
  }
}
