import { z } from "zod";
import { JsonStore } from "../shared/json-store.js";
import type { Logger } from "../shared/logger.js";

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

const settingsSchema = z.strictObject({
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
});

export type WirebotSettings = z.infer<typeof settingsSchema>;
export type McpServerSetting = z.infer<typeof mcpServerSchema>;

const defaults: WirebotSettings = {
  remoteClientContext: true,
  defaultAgent: null,
  agentOptions: {},
  mcpServers: [],
};

const storedSchema = z.union([
  settingsSchema.extend({ version: z.literal(2) }),
  z
    .strictObject({ version: z.literal(1), remoteClientContext: z.boolean() })
    .transform((stored) => ({
      ...defaults,
      version: 2 as const,
      remoteClientContext: stored.remoteClientContext,
    })),
]);

type Stored = WirebotSettings & { readonly version: 2 };

export class WirebotSettingsStore extends JsonStore<Stored> {
  public constructor(path: string, logger: Logger) {
    super(
      path,
      storedSchema,
      { version: 2, ...defaults },
      logger,
      "Ignoring invalid Wirebot settings",
    );
  }

  public read(): WirebotSettings {
    const { version: _version, ...settings } = this.state;
    return settings;
  }

  /** Apply `change` to the settings as they are now, so that no change undoes another. */
  public async update(change: (current: WirebotSettings) => unknown): Promise<WirebotSettings> {
    const settings = settingsSchema.parse(change(this.read()));
    await this.persist({ version: 2, ...settings });
    return settings;
  }
}
