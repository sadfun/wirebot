/**
 * A TryCloudflare quick tunnel to the web app, for a deployment without a
 * PUBLIC_URL. It needs no Cloudflare account, but carries no guarantee
 * either: cloudflared may end, and gets another address each time it starts.
 * The tunnel starts it again for as long as it is wanted, and tells of every
 * change of the address.
 */
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { deferred } from "../shared/async.js";
import { externalProcessEnvironment } from "../shared/environment.js";
import { BridgeError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { terminateChild } from "../shared/process.js";

/** Cloudflare's own address for asking for a tunnel stands in cloudflared's errors. */
const urlPattern = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/u;
const addressTimeoutMs = 30_000;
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

type Cloudflared = ChildProcessByStdio<null, Readable, Readable>;

/** Told of each change of the address: undefined while there is none. */
export type AddressListener = (url: string | undefined) => void;

export class QuickTunnel {
  readonly #options: QuickTunnelOptions;
  readonly #stopping = new AbortController();
  readonly #listeners = new Set<AddressListener>();
  #url: string | undefined;
  #running: Promise<void> | undefined;

  public constructor(options: QuickTunnelOptions) {
    this.#options = options;
  }

  /** The address the web app has now; undefined while there is none. */
  public get url(): string | undefined {
    return this.#url;
  }

  public onChange(listener: AddressListener): void {
    this.#listeners.add(listener);
  }

  /**
   * Opens the tunnel and keeps it open until `stop`. Resolves with the first
   * address, or with undefined when the first try got none; the tries go on
   * either way. Rejects where cloudflared is not installed.
   */
  public async start(): Promise<string | undefined> {
    if (this.#running !== undefined) {
      throw new BridgeError("Quick tunnel is already started", "TUNNEL_ALREADY_STARTED");
    }
    if (Bun.which(cloudflaredBinary) === null) {
      throw new BridgeError("cloudflared is not installed", "TUNNEL_START_FAILED");
    }
    const first = deferred<string | undefined>();
    this.#running = this.keepOpen(first.resolve).finally(() => first.resolve(undefined));
    return await first.promise;
  }

  /** Ends the tunnel, or the wait for the next one, and resolves once cloudflared is gone. */
  public async stop(): Promise<void> {
    this.#stopping.abort();
    await this.#running;
  }

  private async keepOpen(tried: (url: string | undefined) => void): Promise<void> {
    const { signal } = this.#stopping;
    let pauseMs = shortestPauseMs;
    while (!signal.aborted) {
      const startedAt = Date.now();
      const reason = await this.runCloudflared(tried);
      tried(undefined);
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
  private async runCloudflared(opened: (url: string) => void): Promise<string> {
    const { signal } = this.#stopping;
    const child = this.spawn();
    const ended = deferred<string>();
    child.once("error", (error) => ended.resolve(`cloudflared failed: ${error.message}`));
    child.once("exit", (code, by) => ended.resolve(`cloudflared exited (${by ?? code})`));

    const end = (): void => void terminateChild(child);
    signal.addEventListener("abort", end, { once: true });
    let useless: string | undefined;
    const giveUp = (why: string): void => {
      useless = why;
      end();
    };
    const silence = setTimeout(() => giveUp("cloudflared gave no address"), addressTimeoutMs);
    let running = true;
    this.onLine(child, (line) => {
      // What it wrote may be read after its end.
      if (!running) return;
      if (line.includes(goneText)) giveUp("Cloudflare let go of it");
      const url = urlPattern.exec(line)?.[0];
      if (url === undefined) return;
      clearTimeout(silence);
      opened(url);
      this.changeTo(url);
    });

    const reason = await ended.promise;
    running = false;
    clearTimeout(silence);
    signal.removeEventListener("abort", end);
    this.changeTo(undefined);
    return useless ?? reason;
  }

  private spawn(): Cloudflared {
    const { host, port } = this.#options;
    const origin = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`;
    return spawn(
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
        shell: false,
      },
    );
  }

  private onLine(child: Cloudflared, read: (line: string) => void): void {
    for (const output of [child.stdout, child.stderr]) {
      createInterface({ input: output, crlfDelay: Number.POSITIVE_INFINITY }).on("line", (line) => {
        this.#options.logger.debug("cloudflared", { line });
        read(line);
      });
    }
  }

  private changeTo(url: string | undefined): void {
    if (this.#url === url) return;
    this.#url = url;
    if (url !== undefined) this.#options.logger.info("The web app is on a quick tunnel", { url });
    // Nobody needs to follow a tunnel that is closing for good.
    if (this.#stopping.signal.aborted) return;
    for (const listener of this.#listeners) listener(url);
  }
}
