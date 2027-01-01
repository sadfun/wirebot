import { afterEach, describe, expect, test } from "bun:test";
import {
  ownerButtonHeaders,
  refusedMcpUrl,
  settingsView,
  signedInitData,
  startTestApp,
  telegram,
  testPrincipal,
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
  const token = app.auth.issue(testPrincipal);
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
      "/app/settings/access",
      "/app/settings/mcp",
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
      "/api/access",
      "/api/access/search?messenger=slack&query=",
      "/api/access/rules",
      "/api/access/ask",
      "/api/auth/link",
      "/api/skills",
      "/api/skills/resource?skill=test",
      "/api/usage",
      "/api/schedules",
      "/api/schedules/test",
      "/api/agents/restart",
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

  test("rejects CSRF, simple cross-origin requests, and whoever is not the owner any more", async () => {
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
    app.dropOwner();
    expect(
      (await request("/api/settings", { headers: { ...browserHeaders, Cookie: cookie } })).status,
    ).toBe(403);
  });

  test("makes schedules for the chat the browser was signed in from", async () => {
    app = await startTestApp();
    const { cookie } = await signIn();
    const headers = { ...browserHeaders, Cookie: cookie };
    expect(await (await request("/api/schedules", { headers })).json()).toEqual({ schedules: [] });
    await request("/api/schedules", { method: "POST", headers, body: newSchedule });
    expect(app.scheduleBindings).toEqual([testPrincipal]);
  });
});

const newSchedule = JSON.stringify({
  name: "Test",
  prompt: "Test",
  rrule: "FREQ=DAILY",
  idempotency_key: "test",
});

describe("Telegram Mini App", () => {
  const status = async (headers: Record<string, string>) =>
    (await request("/api/settings", { headers })).status;

  test("answers the owner alone, in a page their own button opened", async () => {
    app = await startTestApp({ messengers: [telegram] });
    expect(await status(ownerButtonHeaders())).toBe(200);
    expect(await status(signedInitData(43))).toBe(403);
    expect(await status(signedInitData(42, 3601))).toBe(401);
    expect(await status({ Authorization: "tma forged" })).toBe(401);
    // What Telegram signs, it signs for a page of an agent's too.
    for (const key of [undefined, "", "guessed"]) {
      const headers = {
        ...signedInitData(42),
        ...(key === undefined ? {} : { "X-Wirebot-Key": key }),
      };
      const refusal = await request("/api/settings", { headers });
      expect(refusal.status).toBe(401);
      expect(((await refusal.json()) as { error: string }).error).toContain("Settings button");
    }
  });

  test("makes schedules for the owner's own chat with the bot", async () => {
    app = await startTestApp({ messengers: [telegram] });
    await request("/api/schedules", {
      method: "POST",
      headers: { ...ownerButtonHeaders(), "Content-Type": "application/json" },
      body: newSchedule,
    });
    expect(app.scheduleBindings).toEqual([
      expect.objectContaining({ owner: { provider: "telegram", resource: "user", id: "42" } }),
    ]);
  });

  test("gives the owner a link that signs a browser in, once", async () => {
    app = await startTestApp({ messengers: [telegram] });
    const link = async (headers: Record<string, string>) =>
      await request("/api/auth/link", { method: "POST", headers });
    expect((await link(signedInitData(42))).status).toBe(401);
    const { path } = (await (await link(ownerButtonHeaders())).json()) as { path: string };
    const [page, token] = path.split("#login=");
    expect(page).toBe("/app");
    const exchange = async () =>
      await request("/api/auth/exchange", {
        method: "POST",
        headers: browserHeaders,
        body: JSON.stringify({ token }),
      });
    const signedIn = await exchange();
    const Cookie = signedIn.headers.get("set-cookie") as string;
    const headers = { ...browserHeaders, Cookie };
    expect(await (await request("/api/auth/session", { headers })).json()).toEqual({
      provider: "telegram",
    });
    expect((await exchange()).status).toBe(401);
    // A session ends after its hours: it makes no link to another.
    expect((await link(headers)).status).toBe(403);
  });
});

test("settings changes require the owner, signed in, and the CSRF header", async () => {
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
