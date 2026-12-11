import { z } from "zod";
import type { ProviderSettings } from "../generated/codex/v2/ProviderSettings.js";
import { BridgeError } from "../shared/errors.js";
import type { ModelProviderCapability } from "./config-service.js";

const keyPattern = /^WIREBOT_PROVIDER_[A-Z0-9_]+$/;
const field = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((value) => !/\p{Cc}/u.test(value));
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
      .optional(),
    envKey: z.string().regex(keyPattern).nullable().optional(),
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

const expectedVersion = z.string().min(1).nullable();
const updateSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("default"), providerId: field, expectedVersion }),
  z.strictObject({ action: z.literal("save"), settings: patch, expectedVersion }),
]);
export type ProviderUpdate = z.infer<typeof updateSchema>;

export function parseProviderUpdate(input: unknown): ProviderUpdate {
  const result = updateSchema.safeParse(input);
  if (!result.success)
    throw new BridgeError(
      "Invalid provider settings. Check the URL and environment variable name.",
      "INVALID_PROVIDER",
    );
  return result.data;
}

// Only host-designated gateway key names may be selected in the web app.
export function visibleSettings(settings: ProviderSettings): ProviderSettings {
  if (
    settings.type !== "customGateway" ||
    settings.auth.mode === "none" ||
    (settings.auth.mode === "environmentVariable" && keyPattern.test(settings.auth.envKey))
  )
    return settings;
  return { type: "customGateway", auth: { mode: "externallyConfigured", envKey: null } };
}

export function checkProviderUpdate(
  update: ProviderUpdate,
  providers: readonly ModelProviderCapability[],
): void {
  if (update.action === "default") {
    const target = providers.find((p) => p.id === update.providerId);
    if (!target?.allowed || target.isDefault)
      throw new BridgeError("Cannot switch to this provider.", "INVALID_PROVIDER");
    return;
  }
  const settings = update.settings;
  const existing = providers.find((p) => p.id === settings.providerId);
  if (existing && (!existing.canEdit || existing.settings.type !== settings.type)) {
    throw new BridgeError("This provider is managed by Codex.", "INVALID_PROVIDER");
  }
  if (settings.type !== "customGateway") return;
  if (settings.providerId == null) {
    if (!settings.name || !settings.baseUrl)
      throw new BridgeError("Enter a name and a gateway URL.", "INVALID_PROVIDER");
  } else if (!existing) {
    throw new BridgeError("Gateway no longer exists.", "INVALID_PROVIDER");
  }
}
