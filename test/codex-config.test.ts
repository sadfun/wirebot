import { expect, test } from "bun:test";
import { CodexConfigService } from "../src/codex/config-service.js";
import type { CodexAppServer } from "../src/codex/rpc.js";

test("retired personality config is left untouched by Wirebot settings", async () => {
  const writes: unknown[] = [];
  const rpc = {
    async request(message: { method: string; params?: unknown }): Promise<unknown> {
      switch (message.method) {
        case "config/read":
          return {
            config: { model_provider: null },
            layers: [
              {
                name: { type: "user", profile: null },
                version: "v1",
                config: { model: "gpt-6", personality: "friendly" },
                disabledReason: null,
              },
            ],
          };
        case "modelProvider/list":
          return {
            data: [
              {
                id: "corp",
                name: "Corporate",
                canEdit: true,
                baseUrl: null,
                settings: {
                  type: "customGateway",
                  auth: { mode: "environmentVariable", envKey: "PRIVATE" },
                },
              },
            ],
            defaultProviderId: "corp",
            canChangeDefault: false,
          };
        case "model/list":
        case "permissionProfile/list":
        case "experimentalFeature/list":
          return { data: [], nextCursor: null };
        case "configRequirements/read":
          return { requirements: null };
        case "config/batchWrite":
          writes.push(message.params);
          return {};
        default:
          throw new Error(`Unexpected RPC: ${message.method}`);
      }
    },
  } as unknown as CodexAppServer;
  const service = new CodexConfigService(rpc);

  const snapshot = await service.read();
  expect(snapshot.capabilities.modelProviders).toEqual([
    {
      id: "corp",
      displayName: "Corporate",
      baseUrl: null,
      canEdit: false,
      settings: { type: "customGateway", auth: { mode: "externallyConfigured", envKey: null } },
      isDefault: true,
      allowed: true,
    },
  ]);
  await expect(
    service.updateProvider({
      action: "save",
      expectedVersion: "v1",
      settings: { type: "customGateway", providerId: "corp", baseUrl: "https://other.invalid" },
    }),
  ).rejects.toThrow("managed");
  await expect(
    service.update({ expectedVersion: "v1", values: { model_provider: "bypass" } }),
  ).rejects.toThrow();
  expect(snapshot.values.model).toBe("gpt-6");
  expect("personality" in snapshot.values).toBe(false);

  await service.update({ expectedVersion: snapshot.version, values: { model: "gpt-6-sol" } });
  expect(writes).toEqual([
    {
      edits: [{ keyPath: "model", value: "gpt-6-sol", mergeStrategy: "upsert" }],
      expectedVersion: "v1",
      reloadUserConfig: true,
    },
  ]);
});

test("provider changes respect policy, serialize concurrent saves and preserve omitted fields", async () => {
  const writes: unknown[] = [];
  let version = 0;
  let canChangeDefault = true;
  const rpc = {
    async request({ method, params }: { method: string; params: unknown }) {
      switch (method) {
        case "config/read":
          return {
            layers: [
              { name: { type: "user", profile: null }, version: String(version), config: {} },
            ],
          };
        case "modelProvider/list":
          return {
            canChangeDefault,
            defaultProviderId: "openai",
            data: [
              { id: "openai", name: "OpenAI", canEdit: false, settings: { type: "openai" } },
              ...["local", "restricted"].map((id) => ({
                id,
                name: id,
                canEdit: true,
                settings: { type: "customGateway", auth: { mode: "none" } },
              })),
            ],
          };
        case "configRequirements/read":
          return { requirements: { allowedModelProviders: ["openai", "local"] } };
        case "model/list":
        case "permissionProfile/list":
        case "experimentalFeature/list":
          return { data: [], nextCursor: null };
        case "modelProvider/default/set":
        case "modelProvider/config/write":
          version++;
          writes.push({ method, params });
          return {};
        default:
          throw new Error(method);
      }
    },
  } as unknown as CodexAppServer;
  const service = new CodexConfigService(rpc);
  const select = { action: "default", providerId: "local", expectedVersion: "0" };
  await expect(service.updateProvider({ ...select, providerId: "restricted" })).rejects.toThrow(
    "Cannot switch",
  );
  canChangeDefault = false;
  await expect(service.updateProvider(select)).rejects.toThrow("Cannot switch");
  canChangeDefault = true;
  const settings = { type: "customGateway", providerId: "local", envKey: "WIREBOT_PROVIDER_LOCAL" };
  const save = { action: "save", settings, expectedVersion: "0" };
  await Promise.all([
    service.updateProvider(select),
    expect(service.updateProvider(save)).rejects.toThrow("Settings changed"),
  ]);
  await service.updateProvider({ ...save, expectedVersion: "1" });
  expect(writes).toEqual([
    { method: "modelProvider/default/set", params: { providerId: "local" } },
    { method: "modelProvider/config/write", params: { settings } },
  ]);
});
