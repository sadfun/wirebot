import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ZodError } from "zod";
import { ScheduleError } from "../../src/automations/schedules.js";
import {
  Access,
  type ConfiguredAccess,
  type Directory,
  isSame,
  type Known,
} from "../../src/core/access.js";
import type { MessagingChannel } from "../../src/core/channel.js";
import { WirebotSettingsStore } from "../../src/core/settings-store.js";
import { AccessController } from "../../src/miniapp/access.js";
import { miniAppKey } from "../../src/miniapp/auth.js";
import { type AppPrincipal, BrowserAuth } from "../../src/miniapp/browser-auth.js";
import type { MiniAppController, SettingsView } from "../../src/miniapp/controller.js";
import { MiniAppServer, type MiniAppServerOptions } from "../../src/miniapp/server.js";
import type { Keeping } from "../../src/shared/apart.js";
import { Logger } from "../../src/shared/logger.js";
import { openStorage } from "../../src/storage/schema.js";

const botToken = "123456:TEST_BOT_TOKEN";

/** What a page sends that a bot opened for someone in Telegram, which signs who they are. */
export function signedInitData(userId: number, age = 0): { readonly Authorization: string } {
  const data = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1_000) - age),
    user: JSON.stringify({ id: userId }),
  });
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const fields = [...data].map(([key, value]) => `${key}=${value}`).sort();
  data.set("hash", createHmac("sha256", secret).update(fields.join("\n")).digest("hex"));
  return { Authorization: `tma ${data}` };
}

/** What the Mini App sends that `telegram`'s owner opened with their button. */
export function ownerButtonHeaders() {
  return { ...signedInitData(42), "X-Wirebot-Key": miniAppKey(botToken, "42") };
}

export const testPrincipal: AppPrincipal = {
  owner: { provider: "slack", resource: "user", id: "U_OWNER" },
  conversation: { provider: "slack", resource: "conversation", id: "slack:D_OWNER" },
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

/** A messenger for the Access page: whom it knows, and whom its configuration lets in. */
export interface TestMessenger extends ConfiguredAccess {
  readonly name: string;
  readonly kinds: Directory["kinds"];
  readonly known: readonly Known[];
  /** What its own app needs to ask the owner whom to let in; it cannot ask without. */
  readonly request?: string;
  readonly isDown?: boolean;
}

export interface TestAppOptions {
  /** The built web app; an empty one serves for its HTTP. */
  readonly assets?: string;
  readonly messengers?: readonly TestMessenger[];
  readonly keeping?: Keeping;
  /** A moment the messengers take to answer. */
  readonly delayMs?: number;
}

export const slack: TestMessenger = {
  name: "slack",
  owner: "U_OWNER",
  letIn: [],
  kinds: ["person", "channel", "workspace"],
  known: [{ kind: "person", id: "U_OWNER", name: "Olga Owner", detail: "@olga" }],
};

/** One whose owner is the person 42. */
export const telegram: TestMessenger = {
  name: "telegram",
  owner: "42",
  letIn: [],
  kinds: ["person", "chat"],
  known: [{ kind: "person", id: "42", name: "Olga Owner", detail: "@olga" }],
  request: "prepared-request",
};

function channelOf(messenger: TestMessenger, delayMs: number): MessagingChannel {
  const { name, kinds, known, request } = messenger;
  const answer = async <T>(value: T): Promise<T> => {
    await Bun.sleep(delayMs);
    if (messenger.isDown) throw new Error("Not connected");
    return value;
  };
  const directory: Directory = {
    kinds,
    search: async (words) =>
      await answer(
        known.filter((one) =>
          [one.name, one.detail ?? "", one.id].some((text) =>
            text.toLowerCase().includes(words.toLowerCase()),
          ),
        ),
      ),
    lookUp: async (subject) => await answer(known.find((one) => isSame(one, subject))),
    ...(request === undefined ? {} : { ask: async () => await answer(request) }),
  };
  return { name, directory } as MessagingChannel;
}

/** Exercises the real HTTP server and the real rules; only the agents and messengers are local fakes. */
export async function startTestApp(options: TestAppOptions = {}) {
  const { messengers = [slack], keeping = "whole", delayMs = 0 } = options;
  const folder = await mkdtemp(join(tmpdir(), "wirebot-browser-test-"));
  const assets = options.assets ?? folder;
  if (options.assets === undefined) {
    await Promise.all(
      ["index.html", "app.js", "app.css", "favicon.ico"].map((name) =>
        Bun.write(
          join(assets, name),
          name === "index.html" ? "<!doctype html><title>Wirebot</title>" : "",
        ),
      ),
    );
  }
  const logger = new Logger("error");
  const storage = openStorage(folder, logger);
  const access = new Access(
    storage,
    new WirebotSettingsStore(storage),
    new Map(messengers.map((messenger) => [messenger.name, messenger])),
  );
  let hasOwner = true;
  const auth = new BrowserAuth((person) => hasOwner && access.isOwner(person));
  const telegramOwner = messengers.find(({ name }) => name === "telegram")?.owner;
  const fieldUpdates: unknown[] = [];
  const wirebotUpdates: unknown[] = [];
  /** Whose schedules would be made, and where they would speak. */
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
  const server = new MiniAppServer({
    host: "127.0.0.1",
    port: 0,
    browserAuth: auth,
    assetDirectory: assets,
    telegram: telegramOwner === undefined ? undefined : { botToken, owner: telegramOwner },
    access: new AccessController({
      access,
      channels: messengers.map((messenger) => channelOf(messenger, delayMs)),
      isConnected: (name) => messengers.some((one) => one.name === name && !one.isDown),
      keeping,
      logger,
    }),
    // The server reaches the controller only through this surface; the class's
    // private state (agents, stores) is what the fake stands in for.
    controller: controller as unknown as MiniAppController,
    schedules: {
      list: () => [],
      create: (_input, binding) => {
        scheduleBindings.push(binding);
        throw new ScheduleError("invalid", "Captured binding");
      },
      update: () => {
        throw new ScheduleError("not_found", "Schedule not found");
      },
      delete: () => {
        throw new ScheduleError("not_found", "Schedule not found");
      },
    },
    logger,
  } satisfies MiniAppServerOptions);
  const url = await server.start();
  return {
    server,
    url,
    auth,
    access,
    scheduleBindings,
    fieldUpdates,
    wirebotUpdates,
    restarts: () => restarts,
    /** The configuration names another owner. */
    dropOwner: () => {
      hasOwner = false;
    },
    close: async () => {
      await server.stop();
      storage.close();
      await rm(folder, { recursive: true, force: true });
    },
  };
}
