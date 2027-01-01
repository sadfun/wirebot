import { z } from "zod";
import type { ProviderReference } from "../../core/channel.js";
import { decodeBase64UrlJson, encodeBase64UrlJson } from "../../shared/text.js";

/** Whether it is an id of Discord's. */
export function isSnowflake(id: string): boolean {
  return /^\d{15,20}$/u.test(id);
}

const destinationSchema = z.object({
  version: z.literal(1),
  channelId: z.string().refine(isSnowflake),
});

export function discordDeliveryTarget(channelId: string): ProviderReference {
  return {
    provider: "discord",
    resource: "destination",
    id: encodeBase64UrlJson({ version: 1, channelId }),
  };
}

export function parseDiscordDeliveryTarget(reference: ProviderReference): string {
  if (reference.provider !== "discord" || reference.resource !== "destination") {
    throw new Error("The delivery target does not belong to Discord");
  }
  return destinationSchema.parse(decodeBase64UrlJson(reference.id)).channelId;
}
