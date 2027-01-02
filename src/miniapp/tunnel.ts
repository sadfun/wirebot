/**
 * A TryCloudflare quick tunnel to the web app, for a deployment without a
 * PUBLIC_URL. It needs no Cloudflare account, but carries no guarantee
 * either: cloudflared may end, and gets another address each time it starts.
 * The tunnel starts it again for as long as it is wanted, and tells of every
 * change of the address.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { externalProcessEnvironment } from "../shared/environment.js";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";

/** Cloudflare's own address for asking for a tunnel stands in cloudflared's errors. */
const urlPattern = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/u;
const addressTimeoutMs = 30_000;
const stopTimeoutMs = 5_000;
/** What cloudflared repeats, without ending, once Cloudflare has let go of its tunnel, as after ten minutes offline. */
const goneText = "Tunnel not found";
/** The pause before starting again doubles from one to the other; a tunnel that held longer resets it. */
const shortestPauseMs = 2_000;
const longestPauseMs = 5 * 60_000;
/** Resolved from PATH; the container image bakes the pinned build into a PATH directory. */
const cloudflaredBinary = "cloudflared";

export interface QuickTunnelOptions {
  readonly host: string;
  readonly port: number;
  readonly logger: Logger;
}

export class QuickTunnel {
  readonly #options: QuickTunnelOptions;
  readonly #stopping = new AbortController();
  #url: string | undefined;
  #running = Promise.resolve();

  public constructor(options: QuickTunnelOptions) {
    this.#options = options;
  }

  public static isInstalled(): boolean {
    return Bun.which(cloudflaredBinary) !== null;
  }

  /** The address the web app has now; undefined while there is none. */
  public get url(): string | undefined {
    return this.#url;
  }

  /**
   * Opens the tunnel, and another whenever it is down, until `stop`; `changed`
   * hears of each change of `url`. Resolves once the first try brought an
   * address, or none; the tries go on either way.
   */
  public async start(changed: () => void): Promise<void> {
    const tried = Promise.withResolvers<void>();
    const moved = (url: string | undefined): void => {
      tried.resolve();
      if (url === this.#url) return;
      this.#url = url;
      if (url !== undefined) this.#options.logger.info("The web app is on a quick tunnel", { url });
      // Nobody needs to follow a tunnel that is closing for good.
      if (!this.#stopping.signal.aborted) changed();
    };
    this.#running = this.keepOpen(moved).finally(tried.resolve);
    await tried.promise;
  }

  /** Ends the tunnel, or the wait for the next one, and resolves once cloudflared is gone. */
  public async stop(): Promise<void> {
    this.#stopping.abort();
    await this.#running;
  }

  private async keepOpen(moved: (url: string | undefined) => void): Promise<void> {
    const { signal } = this.#stopping;
    let pauseMs = shortestPauseMs;
    while (!signal.aborted) {
      const startedAt = Date.now();
      const reason = await this.runCloudflared(moved);
      moved(undefined);
      if (signal.aborted) return;

      if (Date.now() - startedAt > longestPauseMs) pauseMs = shortestPauseMs;
      this.#options.logger.warn("The quick tunnel is down; Wirebot opens another after a pause", {
        reason,
        pauseMs,
      });
      await sleep(pauseMs, undefined, { signal }).catch(() => undefined);
      pauseMs = Math.min(pauseMs * 2, longestPauseMs);
    }
  }

  /** Runs cloudflared from its start to its end, and says why it ended. */
  private async runCloudflared(moved: (url: string) => void): Promise<string> {
    const { host, port, logger } = this.#options;
    const { signal } = this.#stopping;
    const origin = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`;
    const child = spawn(
      cloudflaredBinary,
      [
        "tunnel",
        // Its settings in the home are the agents' to write, and name another tunnel if there are any.
        "--config",
        "/dev/null",
        "--protocol",
        "http2",
        "--no-autoupdate",
        "--url",
        origin,
      ],
      {
        env: externalProcessEnvironment(),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let killing: NodeJS.Timeout | undefined;
    const end = (): void => {
      child.kill();
      killing ??= setTimeout(() => child.kill("SIGKILL"), stopTimeoutMs);
    };
    signal.addEventListener("abort", end, { once: true });
    let useless: string | undefined;
    const giveUp = (why: string): void => {
      useless = why;
      end();
    };
    const silence = setTimeout(() => giveUp("cloudflared gave no address"), addressTimeoutMs);
    const read = async (output: Readable): Promise<void> => {
      for await (const line of createInterface({ input: output })) {
        logger.debug("cloudflared", { line });
        if (line.includes(goneText)) giveUp("Cloudflare let go of it");
        const url = urlPattern.exec(line)?.[0];
        if (url === undefined) continue;
        clearTimeout(silence);
        moved(url);
      }
    };
    try {
      const [[code, by]] = await Promise.all([
        once(child, "exit"),
        read(child.stdout),
        read(child.stderr),
      ]);
      return useless ?? `cloudflared exited (${by ?? code})`;
    } catch (error) {
      return `cloudflared failed: ${errorMessage(error)}`;
    } finally {
      clearTimeout(silence);
      clearTimeout(killing);
      signal.removeEventListener("abort", end);
    }
  }
}
