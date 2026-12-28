import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ZodError } from "zod";
import { ScheduleError } from "../../src/automations/schedules.js";
import type { ProviderReference } from "../../src/core/channel.js";
import { type AppPrincipal, BrowserAuth } from "../../src/miniapp/browser-auth.js";
import type { MiniAppController, SettingsView } from "../../src/miniapp/controller.js";
import { MiniAppServer, type MiniAppServerOptions } from "../../src/miniapp/server.js";
import { Logger } from "../../src/shared/logger.js";

export const testPrincipal: AppPrincipal = {
  owner: { provider: "slack", resource: "user", id: "U_ADMIN" },
  conversation: { provider: "slack", resource: "conversation", id: "slack:D_ADMIN" },
  deliveryTarget: { provider: "slack", resource: "destination", id: "private-dm-target" },
};

export const settingsView: SettingsView = {
  wirebotVersion: "0.0.0-test",
  agents: [{ id: "codex", name: "Codex", signedIn: true, note: "ChatGPT" }],
  fields: [
    {
      key: "agent",
      type: "select",
      label: "Provider for new chats",
      value: "Codex",
      selected: "codex",
      choices: [{ value: "codex", label: "Codex" }],
    },
    {
      key: "codex.model",
      agent: { id: "codex", name: "Codex" },
      type: "select",
      label: "Model",
      value: "Test model",
      selected: "test-model",
      choices: [{ value: "test-model", label: "Test model" }],
    },
  ],
  problems: [],
  remoteClientContext: true,
  mcpServers: [],
};

/** A URL the fake refuses, as the settings store would, to show the issue's wire shape. */
export const refusedMcpUrl = "not a url";

type ControllerSurface = Pick<
  MiniAppController,
  | "busy"
  | "view"
  | "setField"
  | "updateWirebot"
  | "usage"
  | "skills"
  | "skillResource"
  | "restartAgents"
>;

/** Exercises the real HTTP server; only the agents and messengers are local fakes. */
export async function startTestApp(assetDirectory?: string, includeTelegram = false) {
  let admin = true;
  const auth = new BrowserAuth(
    (owner) => admin && (owner.provider === "slack" || owner.provider === "discord"),
  );
  const assets = assetDirectory ?? (await mkdtemp(join(tmpdir(), "wirebot-browser-test-")));
  const ownedDirectory = assetDirectory === undefined ? assets : undefined;
  if (ownedDirectory !== undefined) {
    await Promise.all(
      ["index.html", "app.js", "app.css", "favicon.ico"].map((name) =>
        Bun.write(
          join(assets, name),
          name === "index.html" ? "<!doctype html><title>Wirebot</title>" : "",
        ),
      ),
    );
  }
  const fieldUpdates: unknown[] = [];
  const wirebotUpdates: unknown[] = [];
  /** Who asked for schedules, and where a schedule of theirs would speak. */
  const schedulePeople: ProviderReference[] = [];
  const scheduleBindings: unknown[] = [];
  let restarts = 0;
  const controller: ControllerSurface = {
    busy: false,
    view: async () => settingsView,
    setField: async (input) => {
      fieldUpdates.push(input);
      return settingsView;
    },
    updateWirebot: async (input) => {
      const servers = (input as { readonly mcpServers?: readonly { readonly url?: string }[] })
        .mcpServers;
      if (servers?.[0]?.url === refusedMcpUrl) {
        throw new ZodError([
          { code: "custom", path: ["mcpServers", 0, "url"], message: "Invalid URL", input: "" },
        ]);
      }
      wirebotUpdates.push(input);
      return settingsView;
    },
    usage: async () => [
      {
        id: "codex",
        name: "Codex",
        pools: [
          {
            poolId: "plan",
            label: "Plan usage",
            meters: [{ meterId: "5h", label: "5-hour limit", usedPercent: 22 }],
          },
        ],
      },
    ],
    skills: async () => [
      {
        name: "workspace-guide",
        description: "Work with your project files and development tools.",
        builtIn: true,
        path: "/test/skills/workspace-guide/SKILL.md",
      },
    ],
    skillResource: async () => {
      throw new Error("Not used");
    },
    restartAgents: async () => {
      restarts += 1;
    },
  };
  const server = new MiniAppServer({
    host: "127.0.0.1",
    port: 0,
    browserAuth: auth,
    assetDirectory: assets,
    ...(includeTelegram
      ? { telegramAuth: { botToken: "123456:TEST_BOT_TOKEN", allowedUserIds: new Set([42]) } }
      : {}),
    // The server reaches the controller only through this surface; the class's
    // private state (agents, stores) is what the fake stands in for.
    controller: controller as unknown as MiniAppController,
    scheduledRuns: {
      list: async (person) => {
        schedulePeople.push(person);
        return [];
      },
      create: async (_input, binding) => {
        schedulePeople.push(binding.owner);
        scheduleBindings.push(binding);
        throw new ScheduleError("invalid", "Captured binding");
      },
      update: async (person) => {
        schedulePeople.push(person);
        throw new ScheduleError("not_found", "Schedule not found");
      },
      delete: async (person) => {
        schedulePeople.push(person);
        throw new ScheduleError("not_found", "Schedule not found");
      },
    },
    logger: new Logger("error"),
  } satisfies MiniAppServerOptions);
  const url = await server.start();
  return {
    server,
    url,
    auth,
    schedulePeople,
    scheduleBindings,
    fieldUpdates,
    wirebotUpdates,
    restarts: () => restarts,
    setAdmin: (value: boolean) => {
      admin = value;
    },
    close: async () => {
      await server.stop();
      if (ownedDirectory !== undefined) await rm(ownedDirectory, { recursive: true, force: true });
    },
  };
}
