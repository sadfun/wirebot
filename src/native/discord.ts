/**
 * Discord's REST API for agents: `/api/…` goes to discord.com. A client sends
 * `Authorization: Bot <local token>`, and the real token goes on in its place.
 * Discord's edge refuses some clients by their User-Agent (Python's urllib),
 * so a request that does not name itself as a Discord bot goes on as Wirebot.
 */
import { wirebotVersion } from "../shared/version.js";
import type { NativeApi } from "./apis.js";
import { forward, forwardedHeaders } from "./forward.js";
import { isLocalToken, localDiscordToken } from "./tokens.js";

const userAgent = `DiscordBot (https://github.com/sadfun/wirebot, ${wirebotVersion})`;

export function discordApi(botToken: string, port: number): NativeApi {
  const local = localDiscordToken(botToken);
  return {
    messenger: "discord",
    port,
    environment: {
      WIREBOT_DISCORD_API: `http://127.0.0.1:${port}/api`,
      WIREBOT_DISCORD_TOKEN: local,
    },
    answer: async (request) => {
      const url = new URL(request.url);
      if (!url.pathname.startsWith("/api/")) return new Response("Not Found\n", { status: 404 });
      const authorization = request.headers.get("authorization");
      // Without one it goes on as it is, as an interaction's answer or a webhook's message does, with their own token.
      if (authorization !== null && !isLocalToken(authorization, `Bot ${local}`)) {
        return Response.json({ message: "401: Unauthorized", code: 0 }, { status: 401 });
      }

      const headers = forwardedHeaders(request.headers);
      if (authorization !== null) headers.set("authorization", `Bot ${botToken}`);
      if (!/^DiscordBot \(/u.test(headers.get("user-agent") ?? "")) {
        headers.set("user-agent", userAgent);
      }
      const upstream = new URL(`https://discord.com${url.pathname}${url.search}`);
      return await forward(request, upstream, headers, request.body);
    },
  };
}
