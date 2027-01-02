import { z } from "zod";
import type { Database } from "../storage/database.js";
import { ruleKinds } from "./access.js";

const nameValue = z.strictObject({
  name: z.string().trim().min(1).max(200),
  value: z.string().max(4_096),
});

/** An MCP server in ACP's own shape, given to every agent in every session. */
const mcpServerSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("http"),
    name: z.string().trim().min(1).max(64),
    url: z.url(),
    headers: z.array(nameValue).max(20),
  }),
  z.strictObject({
    type: z.literal("stdio"),
    name: z.string().trim().min(1).max(64),
    command: z.string().trim().startsWith("/", "Use the command's absolute path."),
    args: z.array(z.string().max(4_096)).max(50),
    env: z.array(nameValue).max(50),
  }),
]);

/** Whom the owner lets in, with the name they had then (see `Access`). */
const accessRuleSchema = z.strictObject({
  kind: z.enum(ruleKinds),
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(200),
});

export const settingsSchema = z.strictObject({
  /**
   * How agents talk in the chats people read. `thread`: all they do and write
   * is streamed there. `bot`: only what they send with a tool for it.
   */
  communicationMode: z.enum(["thread", "bot"]),
  remoteClientContext: z.boolean(),
  /** The agent new chats start with; null means the first one Wirebot runs. */
  defaultAgent: z.string().min(1).max(64).nullable(),
  /** Each agent's starting values for its session options (model, effort, mode…), by option id. */
  agentOptions: z.record(
    z.string(),
    z.record(z.string(), z.union([z.string().min(1).max(200), z.boolean()])),
  ),
  mcpServers: z
    .array(mcpServerSchema)
    .max(50)
    .refine(
      (servers) => new Set(servers.map((server) => server.name)).size === servers.length,
      "Each MCP server needs its own name.",
    )
    .refine(
      (servers) => servers.every((server) => server.name !== "wirebot"),
      "The name wirebot belongs to Wirebot's own tools.",
    ),
  /** The rules, by messenger; `Access` alone reads and changes them. */
  access: z.record(z.string(), z.array(accessRuleSchema).max(1_000)),
});

export type WirebotSettings = z.infer<typeof settingsSchema>;
export type CommunicationMode = WirebotSettings["communicationMode"];
export type McpServerSetting = z.infer<typeof mcpServerSchema>;
export type AccessRule = z.infer<typeof accessRuleSchema>;

const defaults: WirebotSettings = {
  communicationMode: "thread",
  remoteClientContext: true,
  defaultAgent: null,
  agentOptions: {},
  mcpServers: [],
  access: {},
};

export class WirebotSettingsStore {
  readonly #database: Database;

  public constructor(database: Database) {
    this.#database = database;
  }

  public read(): WirebotSettings {
    const [stored] = this.#database.documents<Partial<WirebotSettings>>(
      "select settings from settings",
    );
    return { ...defaults, ...stored };
  }

  /** Apply `change` to the settings as they are now, so that no change undoes another. */
  public update(change: (current: WirebotSettings) => unknown): WirebotSettings {
    const settings = settingsSchema.parse(change(this.read()));
    this.#database.run("insert or replace into settings values (1, $settings)", {
      settings: JSON.stringify(settings),
    });
    return settings;
  }
}
