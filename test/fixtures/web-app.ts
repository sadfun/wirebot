import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ZodError } from "zod";
import {
  type ScheduleAsker,
  type ScheduleBinding,
  ScheduleError,
} from "../../src/automations/schedules.js";
import { type AppPrincipal, BrowserAuth } from "../../src/miniapp/browser-auth.js";
import type { MiniAppController, SettingsView } from "../../src/miniapp/controller.js";
import { MiniAppServer, type MiniAppServerOptions } from "../../src/miniapp/server.js";
import { BridgeError } from "../../src/shared/errors.js";
import { Logger } from "../../src/shared/logger.js";
import type { WorkspaceView } from "../../src/workspaces/workspaces.js";

export const testPrincipal: AppPrincipal = {
  workspace: "main",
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

export const workspaces: readonly WorkspaceView[] = ["main", "work"].map((id) => ({
  id,
  name: id,
  isMain: id === "main",
  folder: `/data/${id}`,
  state: "running",
  bots: [{ messenger: "slack", name: `@${id}` }],
  variables: {},
  skills: [],
  mcpServers: [],
}));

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
  const schedulePeople: ScheduleAsker[] = [];
  const scheduleBindings: unknown[] = [];
  /** The workspaces whose settings, skills or schedules were asked for. */
  const opened: string[] = [];
  const workspaceChanges: unknown[] = [];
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
        origin: "built-in",
        folder: "/test/skills/workspace-guide",
      },
    ],
    skillResource: async () => {
      throw new Error("Not used");
    },
    restartAgents: async () => {
      restarts += 1;
    },
  };
  // The server reaches a workspace only through this surface; the class's
  // private state (agents, stores) is what the fake stands in for.
  const workspace = {
    controller: controller as unknown as MiniAppController,
    schedules: {
      list: async (person: ScheduleAsker) => {
        schedulePeople.push(person);
        return [];
      },
      create: async (_input: unknown, binding: ScheduleBinding) => {
        schedulePeople.push(binding.owner);
        scheduleBindings.push(binding);
        throw new ScheduleError("invalid", "Captured binding");
      },
      update: async (person: ScheduleAsker) => {
        schedulePeople.push(person);
        throw new ScheduleError("not_found", "Schedule not found");
      },
      delete: async (person: ScheduleAsker) => {
        schedulePeople.push(person);
        throw new ScheduleError("not_found", "Schedule not found");
      },
    },
  };
  const change = async (...what: unknown[]): Promise<void> => {
    workspaceChanges.push(what);
  };
  const server = new MiniAppServer({
    host: "127.0.0.1",
    port: 0,
    assetDirectory: assets,
    workspaces: {
      browserAuth: auth,
      busy: false,
      isolation: { on: false, fixed: false },
      isEnding: false,
      list: () => workspaces,
      get: (id) => {
        const known = workspaces.find((workspace) => workspace.id === id);
        if (known === undefined) {
          throw new BridgeError("There is no such workspace.", "NO_WORKSPACE");
        }
        return known;
      },
      running: async (id) => {
        opened.push(id);
        return workspaces.some((known) => known.id === id) ? workspace : undefined;
      },
      miniAppBots: () =>
        includeTelegram
          ? [
              {
                workspace: "main",
                botToken: "123456:TEST_BOT_TOKEN",
                allowedUserIds: new Set([42]),
              },
              {
                workspace: "work",
                botToken: "654321:WORK_BOT_TOKEN",
                allowedUserIds: new Set([43]),
              },
            ]
          : [],
      create: async (changes) => {
        if (changes.name === "work") throw new BridgeError("It is taken.", "WORKSPACE_NAME");
        await change("create", changes);
        return "work";
      },
      update: async (id, changes) => await change("update", id, changes),
      delete: async (id) => await change("delete", id),
      setIsolated: async (on) => await change("isolated", on),
      newBotLink: async (name) => `https://t.me/newbot/${name}`,
    },
    logger: new Logger("error"),
  } satisfies MiniAppServerOptions);
  const url = await server.start();
  return {
    server,
    url,
    auth,
    opened,
    workspaceChanges,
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
