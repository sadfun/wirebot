import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { get } from "node:http";
import { settingsView, startTestApp, testPrincipal } from "./fixtures/web-app.js";

let app: Awaited<ReturnType<typeof startTestApp>>;
afterEach(async () => {
  await app?.close();
});
const browserHeaders = { "X-Wirebot-Request": "1", "Content-Type": "application/json" };
async function request(path: string, init?: RequestInit) {
  return fetch(new URL(path, app.url), init);
}
/** One call as the page makes it, with the headers of who makes it. */
async function call(name: string, headers: Record<string, string>, input: unknown = null) {
  return request(`/api/${name}`, { method: "POST", headers, body: JSON.stringify(input) });
}
async function signIn() {
  const token = app.auth.issue(testPrincipal);
  const response = await call("login", browserHeaders, { token });
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie") as string;
  return { token, cookie, headers: { ...browserHeaders, Cookie: cookie.split(";")[0] as string } };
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
      "/app/settings/communication",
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
    for (const path of ["/apps", "/miniapp/unknown", "/miniapp/%2e%2e/%2e%2e/package.json"])
      expect((await request(path)).status).toBe(404);
    expect((await request("/app", { method: "POST" })).status).toBe(405);
    for (const name of [...app.calls, "unknown"]) {
      expect((await call(name, browserHeaders)).status).toBe(401);
    }
    expect((await request("/healthz")).status).toBe(200);
  });

  test("exchanges a link for a protected cookie, restores the session, and revokes it on logout", async () => {
    app = await startTestApp();
    const { token, cookie, headers } = await signIn();
    expect(cookie).toContain("__Host-wirebot_session=");
    for (const flag of ["HttpOnly", "SameSite=Strict", "Secure", "Path=/", "Max-Age=43200"])
      expect(cookie).toContain(flag);
    expect(await (await call("session", headers)).json()).toEqual({ provider: "slack" });
    expect(await (await call("settings", headers)).json()).toEqual(settingsView);
    expect((await call("unknown", headers)).status).toBe(404);
    // A page of an older version asks by GET. Its words are for Telegram, whose sign-in outlives an update.
    const outdated = await request("/api/settings", { headers });
    expect(outdated.status).toBe(401);
    expect(await outdated.json()).toMatchObject({ error: expect.stringContaining("updated") });
    expect((await call("login", headers, { token })).status).toBe(401);
    const logout = await call("logout", headers);
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    // By its code the page tells the end of its session from a proxy's refusal.
    const ended = await call("settings", headers);
    expect(ended.status).toBe(401);
    expect(await ended.json()).toMatchObject({ code: "MINIAPP_UNAUTHORIZED" });
  });

  test("rejects CSRF, simple cross-origin requests, and unauthorized users", async () => {
    app = await startTestApp();
    const { cookie, headers } = await signIn();
    const json = { "Content-Type": "application/json" };
    expect((await call("restartAgents", { ...json, Cookie: cookie })).status).toBe(401);
    expect(app.restarts()).toBe(0);
    expect((await call("settings", { ...headers, "Sec-Fetch-Site": "cross-site" })).status).toBe(
      401,
    );
    const preflight = await request("/api/login", {
      method: "OPTIONS",
      headers: {
        Origin: "https://attacker.example",
        "Access-Control-Request-Headers": "X-Wirebot-Request",
      },
    });
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
    app.setOwner(false);
    expect((await call("settings", headers)).status).toBe(403);
  });

  test("makes schedules for the chat its owner came from", async () => {
    app = await startTestApp();
    const { headers } = await signIn();
    await call("createSchedule", headers, {
      name: "Test",
      prompt: "Test",
      rrule: "FREQ=DAILY",
      idempotency_key: "test",
    });
    expect(app.scheduleBindings).toEqual([testPrincipal]);
  });

  test("keeps Telegram signatures, expiry, and to its owner", async () => {
    app = await startTestApp(undefined, true);
    const now = () => Math.floor(Date.now() / 1000);
    function signed(userId: number, more: Record<string, string> = {}) {
      const data = new URLSearchParams({
        auth_date: String(now()),
        user: JSON.stringify({ id: userId }),
        ...more,
      });
      const secret = createHmac("sha256", "WebAppData").update("123456:TEST_BOT_TOKEN").digest();
      const signature = createHmac("sha256", secret)
        .update(
          [...data]
            .map(([key, value]) => `${key}=${value}`)
            .sort()
            .join("\n"),
        )
        .digest("hex");
      data.set("hash", signature);
      return { "Content-Type": "application/json", Authorization: `tma ${data}` };
    }
    expect((await call("settings", signed(42))).status).toBe(200);
    expect((await call("settings", signed(43))).status).toBe(403);
    for (const more of [
      { auth_date: String(now() - 3601) },
      { auth_date: String(now() + 60) },
      { auth_date: "soon" },
      { user: "null" },
    ]) {
      expect((await call("settings", signed(42, more))).status).toBe(401);
    }
    expect((await call("settings", { ...signed(42), Authorization: "tma forged" })).status).toBe(
      401,
    );
  });
});

test("settings changes require the signed-in owner and CSRF header", async () => {
  app = await startTestApp();
  const { headers } = await signIn();
  const field = { key: "codex.model", value: "test-model" };
  expect((await call("setField", browserHeaders, field)).status).toBe(401);
  const { "X-Wirebot-Request": _, ...simple } = headers;
  expect((await call("setField", simple, field)).status).toBe(401);
  expect(app.fieldUpdates).toEqual([]);
  expect(await (await call("setField", headers, field)).json()).toEqual(settingsView);
  expect(app.fieldUpdates).toEqual([field]);
});

test("a restart of the agents is answered at once, whatever turns they still run", async () => {
  app = await startTestApp();
  const { headers } = await signIn();
  expect((await call("restartAgents", headers)).status).toBe(200);
  expect(app.restarts()).toBe(1);
});

test("an address that is none is answered like any other that is not found", async () => {
  app = await startTestApp();
  // It once ended the process. `fetch` would mend it first.
  const status = await new Promise((resolve) => {
    get({ host: app.url.hostname, port: app.url.port, path: "//" }, (response) => {
      resolve(response.statusCode);
    });
  });
  expect(status).toBe(404);
});

test("a body that is no JSON of a fair size goes no further", async () => {
  app = await startTestApp();
  const { headers } = await signIn();
  const setField = async (type: string, body: string) =>
    (
      await request("/api/setField", {
        method: "POST",
        headers: { ...headers, ...{ "Content-Type": type } },
        body,
      })
    ).status;
  const field = JSON.stringify({ key: "codex.model", value: "test-model" });
  expect(await setField("text/plain", field)).toBe(415);
  expect(await setField("application/json", "{")).toBe(400);
  expect(await setField("application/json", field + " ".repeat(128 * 1_024))).toBe(413);
  expect(app.fieldUpdates).toEqual([]);
});

test("a refused settings body names the field the Mini App shows its issue beside", async () => {
  app = await startTestApp();
  const { headers } = await signIn();
  const server = { type: "http", name: "docs", url: "not a url", headers: [] };
  const response = await call("updateSettings", headers, { mcpServers: [server] });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: "Invalid request",
    issues: [{ path: ["mcpServers", 0, "url"], message: "Invalid URL" }],
  });
  expect(app.wirebotUpdates).toEqual([]);
});
