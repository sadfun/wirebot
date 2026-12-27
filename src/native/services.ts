/**
 * Keeps the agents' long-running scripts running, with runit. A service is a
 * folder `<data>/services/<name>/` holding an executable `run`, in any
 * language, that execs its program in the foreground, and optionally
 * `log/run`, such as `exec svlogd -tt ./main`; `sv status|restart|down|up
 * <name>` controls it, and runit starts again what exits. Where runit is
 * installed, Wirebot runs runsvdir over the folder from its start to its
 * stop, and starts it again when it ends on its own: a crash must not leave
 * the scripts unsupervised.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { endProcess } from "../acp/process.js";
import { deferred } from "../shared/async.js";
import { externalProcessEnvironment } from "../shared/environment.js";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";

const runsvdir = "runsvdir";
const restartPauseMs = 2_000;
/** runsvdir exits as soon as it has told each service's runsv to stop it. */
const hangUpWaitMs = 5_000;

export class Services {
  public readonly directory: string;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #logger: Logger;
  readonly #stopping = new AbortController();
  #running: Promise<void> = Promise.resolve();
  /** runsvdir now: its process group holds its runsv processes and their services. */
  #child: ChildProcess | undefined;

  private constructor(directory: string, environment: NodeJS.ProcessEnv, logger: Logger) {
    this.directory = directory;
    this.#environment = environment;
    this.#logger = logger;
  }

  /**
   * Supervises the services of `<dataDirectory>/services`, each started with
   * `environment` and `SVDIR`; undefined where runit is not installed.
   */
  public static async start(
    dataDirectory: string,
    environment: Readonly<Record<string, string>>,
    logger: Logger,
  ): Promise<Services | undefined> {
    if (Bun.which(runsvdir) === null) return undefined;
    const directory = join(dataDirectory, "services");
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
    } catch (error) {
      logger.warn("The agents' services have no folder; nothing supervises them", {
        directory,
        error: errorMessage(error),
      });
      return undefined;
    }
    const services = new Services(
      directory,
      externalProcessEnvironment({ ...environment, SVDIR: directory }),
      logger,
    );
    services.#running = services.keepRunning();
    logger.info("runit supervises the agents' services", { directory });
    return services;
  }

  /** Stop every service: runit asks each to end, and what has not within a few seconds is killed. */
  public async stop(): Promise<void> {
    this.#stopping.abort();
    await Promise.race([this.#running, sleep(hangUpWaitMs, undefined, { ref: false })]);
    if (this.#child !== undefined) await endProcess(this.#child);
  }

  private async keepRunning(): Promise<void> {
    const { signal } = this.#stopping;
    while (!signal.aborted) {
      const reason = await this.supervise();
      if (signal.aborted) return;
      this.#logger.warn("runsvdir ended; Wirebot starts it again after a pause", {
        reason,
        pauseMs: restartPauseMs,
      });
      await sleep(restartPauseMs, undefined, { signal }).catch(() => undefined);
    }
  }

  /**
   * Runs runsvdir until it ends, and says how it ended. Stopping hangs it up:
   * on HUP it stops every service and exits, where on TERM they would run on.
   * Its runsv processes stay in its process group (no `-P`), and whatever
   * ended runsvdir, the rest of the group is ended after it, killed if need
   * be: a runsv that outlived it would keep its service, out of reach of the
   * next runsvdir and of Wirebot's stop.
   */
  private async supervise(): Promise<string> {
    const child = spawn(runsvdir, [this.directory], {
      env: this.#environment,
      stdio: "ignore",
      // A group of its own: a Ctrl-C in Wirebot's terminal reaches the services only through Wirebot.
      detached: true,
    });
    this.#child = child;
    const ended = deferred<string>();
    child.once("error", (error) => ended.resolve(`runsvdir failed: ${error.message}`));
    child.once("exit", (code, by) => ended.resolve(`runsvdir exited (${by ?? code})`));
    const hangUp = (): void => {
      child.kill("SIGHUP");
    };
    this.#stopping.signal.addEventListener("abort", hangUp, { once: true });
    const reason = await ended.promise;
    this.#stopping.signal.removeEventListener("abort", hangUp);
    await endProcess(child);
    return reason;
  }
}
