import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { WorkspacesView } from "../src/miniapp/server.js";
import {
  refusedMcpUrl,
  settingsView,
  startTestApp,
  testPrincipal,
  workspaces,
} from "./fixtures/web-app.js";

let app: Awaited<ReturnType<typeof startTestApp>>;
afterEach(async () => {
  await app?.close();
});
const browserHeaders = { "X-Wirebot-Request": "1", "Content-Type": "application/json" };
async function request(path: string, init?: RequestInit) {
  return fetch(new URL(path, app.url), init);
}
async function signIn() {
  const token = await app.auth.issue(testPrincipal);
  const response = await request("/api/auth/exchange", {
    method: "POST",
    headers: browserHeaders,
    body: JSON.stringify({ token }),
  });
  expect(response.status).toBe(200);
  return { token, cookie: response.headers.get("set-cookie") as string };
}

describe("Browser HTTP app", () => {
  test("serves browser deep links and legacy miniapp URLs without Telegram configured", async () => {
    app = await startTestApp();
    for (const path of [
      "/",
      "/app",
      "/app/",
      "/app/settings",
      "/app/settings/new-chats",
      "/app/settings/mcp",
      "/app/settings/workspaces/work",
      "/app/skills",
      "/app/schedules",
      "/miniapp",
      "/miniapp/",
      "/miniapp/app.js",
      "/miniapp/app.css",
      "/favicon.ico",
    ]) {
      expect((await request(path)).status).toBe(200);
      expect((await request(path, { method: "HEAD" })).status).toBe(200);
    }
    expect((await request("/favicon.ico")).headers.get("content-type")).toBe("image/x-icon");
    expect((await request("/app/unknown")).status).toBe(404);
    expect((await request("/app", { method: "POST" })).status).toBe(405);
    for (const path of [
      "/api/auth/session",
      "/api/settings",
      "/api/settings/field",
      "/api/skills",
      "/api/skills/resource?skill=test",
      "/api/usage",
      "/api/schedules",
      "/api/schedules/test",
      "/api/agents/restart",
      "/api/workspaces",
      "/api/unknown",
    ]) {
      expect((await request(path, { method: "POST", headers: browserHeaders })).status).toBe(401);
    }
    expect((await request("/healthz")).status).toBe(200);
  });

  test("exchanges a link for a protected cookie, restores the session, and revokes it on logout", async () => {
    app = await startTestApp();
    const { token, cookie } = await signIn();
    expect(cookie).toContain("__Host-wirebot_session=");
    for (const flag of ["HttpOnly", "SameSite=Strict", "Secure", "Path=/", "Max-Age=43200"])
      expect(cookie).toContain(flag);
    const headers = { ...browserHeaders, Cookie: cookie.split(";")[0] as string };
    expect(await (await request("/api/auth/session", { headers })).json()).toEqual({
      provider: "slack",
    });
    expect(await (await request("/api/settings", { headers })).json()).toEqual(settingsView);
    expect(
      (
        await request("/api/auth/exchange", {
          method: "POST",
          headers,
          body: JSON.stringify({ token }),
        })
      ).status,
    ).toBe(401);
    const logout = await request("/api/auth/logout", { method: "POST", headers });
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await request("/api/settings", { headers })).status).toBe(401);
  });

  test("rejects CSRF, simple cross-origin requests, and unauthorized users", async () => {
    app = await startTestApp();
    const { cookie } = await signIn();
    expect(
      (await request("/api/agents/restart", { method: "POST", headers: { Cookie: cookie } }))
        .status,
    ).toBe(401);
    expect(app.restarts()).toBe(0);
    expect(
      (
        await request("/api/settings", {
          headers: { ...browserHeaders, Cookie: cookie, "Sec-Fetch-Site": "cross-site" },
        })
      ).status,
    ).toBe(401);
    const preflight = await request("/api/auth/exchange", {
      method: "OPTIONS",
      headers: {
        Origin: "https://attacker.example",
        "Access-Control-Request-Headers": "X-Wirebot-Request",
      },
    });
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
    app.setAdmin(false);
    expect(
      (await request("/api/settings", { headers: { ...browserHeaders, Cookie: cookie } })).status,
    ).toBe(403);
  });

  test("asks for schedules as the person signed in, and makes them for the chat they came from", async () => {
    app = await startTestApp();
    const { cookie } = await signIn();
    const headers = { ...browserHeaders, Cookie: cookie };
    await request("/api/schedules", { headers });
    await request("/api/schedules", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Test",
        prompt: "Test",
        rrule: "FREQ=DAILY",
        idempotency_key: "test",
      }),
    });
    await request("/api/schedules/an-id", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ expected_revision: 0, status: "paused" }),
    });
    await request("/api/schedules/an-id", { method: "DELETE", headers });
    expect(app.schedulePeople).toEqual(Array(4).fill(testPrincipal.owner));
    expect(app.scheduleBindings).toEqual([testPrincipal]);
    const discord = {
      workspace: "main",
      owner: { ...testPrincipal.owner, provider: "discord" },
      conversation: { ...testPrincipal.conversation, provider: "discord" },
      deliveryTarget: { ...testPrincipal.deliveryTarget, provider: "discord" },
    };
    const session = await app.auth.exchange(await app.auth.issue(discord));
    await request("/api/schedules", {
      headers: { ...browserHeaders, Cookie: `__Host-wirebot_session=${session}` },
    });
    expect(app.schedulePeople.at(-1)).toEqual(discord.owner);
  });

  test("shows and changes all workspaces for those who manage them, whichever bot they come by", async () => {
    app = await startTestApp();
    const asked = async (
      workspace: string,
      path: string,
      init?: RequestInit,
      owner = testPrincipal.owner,
    ) => {
      const session = await app.auth.exchange(
        await app.auth.issue({ ...testPrincipal, workspace, owner }),
      );
      const headers = { ...browserHeaders, Cookie: `__Host-wirebot_session=${session}` };
      return await request(path, { ...init, headers: { ...headers, ...init?.headers } });
    };
    const inWork = { headers: { "X-Wirebot-Workspace": "work" } };
    const inMain = { headers: { "X-Wirebot-Workspace": "main" } };
    expect((await asked("main", "/api/schedules", inWork)).status).toBe(200);
    expect(app.schedulePeople).toEqual(["admin"]);
    // A schedule speaks in a chat with the workspace's own bot, and this person came from another's.
    const made = await asked("main", "/api/schedules", {
      ...inWork,
      method: "POST",
      body: JSON.stringify({ name: "Test", prompt: "Test", rrule: "FREQ=DAILY" }),
    });
    expect(made.status).toBe(403);
    expect(app.scheduleBindings).toEqual([]);
    expect((await asked("work", "/api/schedules")).status).toBe(200);
    expect(app.schedulePeople.at(-1)).toEqual(testPrincipal.owner);
    expect(app.opened).toEqual(["work", "work", "work"]);
    expect((await asked("work", "/api/settings", inMain)).status).toBe(200);
    const other = { ...testPrincipal.owner, id: "U_OTHER" };
    expect((await asked("work", "/api/settings", inMain, other)).status).toBe(403);
    expect(app.opened).toEqual(["work", "work", "work", "main"]);

    const listed = async (workspace: string, owner?: typeof other) =>
      (await (
        await asked(workspace, "/api/workspaces", undefined, owner)
      ).json()) as WorkspacesView;
    for (const own of ["main", "work"])
      expect(await listed(own)).toEqual({ own, manages: true, workspaces });
    expect(await listed("work", other)).toMatchObject({ own: "work", manages: false });
    expect((await listed("work", other)).workspaces.map(({ id }) => id)).toEqual(["work"]);

    const changes: readonly (readonly [string, string, unknown?])[] = [
      ["POST", "/api/workspaces", { name: "Home" }],
      ["PATCH", "/api/workspaces/work", { bots: { TELEGRAM_BOT_TOKEN: "" } }],
      ["PUT", "/api/workspaces/work/settings", { mcpServers: [] }],
      ["DELETE", "/api/workspaces/work"],
      ["POST", "/api/workspaces/work/telegram-bot"],
    ];
    for (const [method, path, body] of changes) {
      const init = { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
      expect((await asked("work", path, init, other)).status).toBe(403);
      expect((await asked("work", path, init)).ok).toBe(true);
    }
    expect(app.workspaceChanges).toEqual([
      ["create", { name: "Home" }],
      ["update", "work", { bots: { TELEGRAM_BOT_TOKEN: "" } }],
      ["delete", "work"],
    ]);
    expect(app.wirebotUpdates).toEqual([{ mcpServers: [] }]);
  });

  test("keeps Telegram signatures, expiry, allowlists, and who asks for schedules", async () => {
    app = await startTestApp(undefined, true);
    function signed(userId: number, age = 0, token = "123456:TEST_BOT_TOKEN") {
      const data = new URLSearchParams({
        auth_date: String(Math.floor(Date.now() / 1000) - age),
        user: JSON.stringify({ id: userId }),
      });
      const secret = createHmac("sha256", "WebAppData").update(token).digest();
      const signature = createHmac("sha256", secret)
        .update(
          [...data]
            .map(([key, value]) => `${key}=${value}`)
            .sort()
            .join("\n"),
        )
        .digest("hex");
      data.set("hash", signature);
      return { Authorization: `tma ${data}` };
    }
    expect((await request("/api/settings", { headers: signed(42) })).status).toBe(200);
    expect((await request("/api/settings", { headers: signed(43) })).status).toBe(403);
    expect((await request("/api/settings", { headers: signed(42, 3601) })).status).toBe(401);
    expect(
      (await request("/api/settings", { headers: { Authorization: "tma forged" } })).status,
    ).toBe(401);
    await request("/api/schedules", { headers: signed(42) });
    expect(app.schedulePeople).toEqual([{ provider: "telegram", resource: "user", id: "42" }]);
    // The bot whose button opened the app says which workspace it is, and who may use it.
    app.opened.length = 0;
    const work = "654321:WORK_BOT_TOKEN";
    expect((await request("/api/settings", { headers: signed(43, 0, work) })).status).toBe(200);
    expect(app.opened).toEqual(["work"]);
    expect((await request("/api/settings", { headers: signed(42, 0, work) })).status).toBe(403);
  });
});

test("settings changes require an authenticated admin and CSRF header", async () => {
  app = await startTestApp();
  const { cookie } = await signIn();
  const Cookie = cookie.split(";")[0] as string;
  const field = { key: "codex.model", value: "test-model" };
  const put = (headers: Record<string, string>) =>
    request("/api/settings/field", { method: "PUT", headers, body: JSON.stringify(field) });
  expect((await put(browserHeaders)).status).toBe(401);
  expect((await put({ Cookie, "Content-Type": "application/json" })).status).toBe(401);
  expect(app.fieldUpdates).toEqual([]);
  expect(await (await put({ ...browserHeaders, Cookie })).json()).toEqual(settingsView);
  expect(app.fieldUpdates).toEqual([field]);
  const restart = await request("/api/agents/restart", {
    method: "POST",
    headers: { ...browserHeaders, Cookie },
  });
  expect(restart.status).toBe(202);
  expect(await restart.json()).toEqual({ restarting: true });
  expect(app.restarts()).toBe(1);
});

test("a refused settings body names the field the Mini App shows its issue beside", async () => {
  app = await startTestApp();
  const { cookie } = await signIn();
  const headers = { ...browserHeaders, Cookie: cookie.split(";")[0] as string };
  const server = { type: "http", name: "docs", url: refusedMcpUrl, headers: [] };
  const response = await request("/api/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ mcpServers: [server] }),
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: "Invalid request",
    issues: [{ path: "mcpServers.0.url", message: "Invalid URL" }],
  });
  expect(app.wirebotUpdates).toEqual([]);
});
