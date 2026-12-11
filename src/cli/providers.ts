import { text } from "node:stream/consumers";
import { z } from "zod";
import type { ModelProviderConfigWriteResponse } from "../generated/codex/v2/ModelProviderConfigWriteResponse.js";
import type { ModelProviderListResponse } from "../generated/codex/v2/ModelProviderListResponse.js";
import type { ProviderSettingsPatch } from "../generated/codex/v2/ProviderSettingsPatch.js";
import { withServer } from "./server.js";

const field = z.string().trim().min(1);
const patch = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("customGateway"),
    providerId: field.nullable().optional(),
    name: field.optional(),
    baseUrl: z
      .url({ protocol: /^https?$/ })
      .refine((value) => {
        const url = new URL(value);
        return !url.username && !url.password && !url.search && !url.hash;
      })
      .nullable()
      .optional(),
    envKey: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
      .nullable()
      .optional(),
  }),
  z.strictObject({
    type: z.literal("bedrock"),
    providerId: z.enum(["amazon-bedrock", "amazon-bedrock-runtime"]),
    region: field.nullable().optional(),
    profile: field.nullable().optional(),
  }),
  z.strictObject({
    type: z.literal("gcp"),
    providerId: z.literal("gcp"),
    projectId: field.nullable().optional(),
    location: field.nullable().optional(),
    credentialFile: field.nullable().optional(),
  }),
]);

export function parseProviderPatch(input: string): ProviderSettingsPatch {
  try {
    // JSON never contains explicit undefined. Omission preserves a setting and null clears it.
    return patch.parse(JSON.parse(input)) as ProviderSettingsPatch;
  } catch {
    throw new Error("Invalid provider settings. Supply a JSON patch with no inline secrets.");
  }
}

/** Only local operators can redirect inference or select credential sources. */
export async function providers(args: readonly string[]): Promise<void> {
  const [action, id] = args;
  if (
    !((action === "list" || action === "write") && args.length === 1) &&
    !(action === "default" && args.length === 2 && id?.trim())
  ) {
    throw new Error(
      "Expected providers list, providers default ID or providers write < patch.json",
    );
  }
  const settings = action === "write" ? parseProviderPatch(await text(process.stdin)) : undefined;
  await withServer(async (rpc) => {
    if (settings) {
      const { provider } = await rpc.request<ModelProviderConfigWriteResponse>({
        method: "modelProvider/config/write",
        params: { settings },
      });
      console.log(JSON.stringify({ id: provider.id, name: provider.name }));
      return;
    }
    const catalog = await rpc.request<ModelProviderListResponse>({
      method: "modelProvider/list",
      params: {},
    });
    if (id !== undefined) {
      if (!catalog.canChangeDefault) throw new Error("The default provider is managed by Codex.");
      if (!catalog.data.some((provider) => provider.id === id))
        throw new Error("Unknown provider ID");
      await rpc.request({ method: "modelProvider/default/set", params: { providerId: id } });
      console.log(JSON.stringify({ defaultProviderId: id }));
      return;
    }
    console.log(
      JSON.stringify(
        {
          defaultProviderId: catalog.defaultProviderId,
          canChangeDefault: catalog.canChangeDefault,
          providers: catalog.data.map(({ id, name, canEdit, settings }) => ({
            id,
            name,
            canEdit,
            type: settings.type,
          })),
        },
        null,
        2,
      ),
    );
  });
}
