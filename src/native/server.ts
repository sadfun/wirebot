/**
 * Listens for the messengers' APIs on 127.0.0.1, each on its own port. A port
 * that is taken leaves that messenger's API out, and Wirebot runs on without it.
 */
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import type { NativeApi } from "./apis.js";

/** The APIs that listen, and how to stop them. */
export interface ServedApis {
  readonly listening: readonly NativeApi[];
  stop(): Promise<void>;
}

type Server = ReturnType<typeof Bun.serve>;

/** `webPort` is the web app's, which listens already: an API set to it is left out with a word on what to change. */
export function serveNativeApis(
  apis: readonly NativeApi[],
  webPort: number,
  logger: Logger,
): ServedApis {
  const served = apis.flatMap((api) => {
    const server = listen(api, webPort, logger);
    return server === undefined ? [] : [{ api, server }];
  });
  return {
    listening: served.map(({ api }) => api),
    // Long polls and downloads under way end with Wirebot.
    stop: async () => {
      await Promise.all(served.map(async ({ server }) => await server.stop(true)));
    },
  };
}

function listen(api: NativeApi, webPort: number, logger: Logger): Server | undefined {
  if (api.port === webPort) {
    leftOut(api, "it is the web app's port (PORT): move these with WIREBOT_API_PORT", logger);
    return undefined;
  }
  try {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: api.port,
      // The messenger refuses what is too large for it; Wirebot holds none of it.
      maxRequestBodySize: Number.MAX_SAFE_INTEGER,
      // A long poll waits up to 50 seconds for its answer.
      idleTimeout: 0,
      fetch: api.answer,
    });
    logger.info("The messenger's API listens for agents", {
      messenger: api.messenger,
      port: api.port,
    });
    return server;
  } catch (error) {
    leftOut(api, errorMessage(error), logger);
    return undefined;
  }
}

function leftOut(api: NativeApi, error: string, logger: Logger): void {
  logger.warn("The messenger's API for agents could not listen; agents go without it", {
    messenger: api.messenger,
    port: api.port,
    error,
  });
}
