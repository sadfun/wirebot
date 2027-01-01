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
import { spawn } from "node:child_process";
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

export class Services {
  public readonly directory: string;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #container: boolean;
  readonly #logger: Logger;
  readonly #stopping = new AbortController();
  #running: Promise<void> = Promise.resolve();

  private constructor(
    directory: string,
    environment: NodeJS.ProcessEnv,
    container: boolean,
    logger: Logger,
  ) {
    this.directory = directory;
    this.#environment = environment;
    this.#container = container;
    this.#logger = logger;
  }

  /**
   * Supervises the services of `<dataDirectory>/services`, each started with
   * `environment` and `SVDIR`; undefined where runit is not installed.
   */
  public static async start(
    dataDirectory: string,
    environment: Readonly<Record<string, string>>,
    container: boolean,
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
      container,
      logger,
    );
    services.#running = services.keepRunning();
    logger.info("runit supervises the agents' services", { directory });
    return services;
  }

  /**
   * Stop every service: runsvdir is hung up, and each runsv TERMs its service
   * once and closes its log after it; what is left after 5 s is killed.
   */
  public async stop(): Promise<void> {
    this.#stopping.abort();
    await this.#running;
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
   * Runs runsvdir until it ends or Wirebot stops, and says how it ended. Either
   * way its whole process group is ended then, killed if need be: its runsv
   * processes stay in it (no `-P`), and one that outlived runsvdir would keep
   * its service, out of reach of the next runsvdir and of Wirebot's stop. After
   * a crash the group is TERMed, and each runsv stops its service and exits.
   */
  private async supervise(): Promise<string> {
    // As the agents, what runs here cannot change Wirebot's settings in the container (docker/apart).
    const [command, ...args] = this.#container ? ["apart", runsvdir] : [runsvdir];
    const child = spawn(command, [...args, this.directory], {
      env: this.#environment,
      stdio: "ignore",
      // A group of its own: a Ctrl-C in Wirebot's terminal reaches the services only through Wirebot.
      detached: true,
    });
    const ended = deferred<string>();
    child.once("error", (error) => ended.resolve(`runsvdir failed: ${error.message}`));
    child.once("exit", (code, by) => ended.resolve(`runsvdir exited (${by ?? code})`));
    // Hung up, runsvdir has each runsv stop its service as runit does: a second TERM from Wirebot
    // would cut short a service's own graceful stop, and its log's last lines.
    let hungUp = false;
    const stop = (): void => {
      hungUp = child.kill("SIGHUP");
      ended.resolve("Wirebot stops");
    };
    this.#stopping.signal.addEventListener("abort", stop, { once: true });
    const reason = await ended.promise;
    this.#stopping.signal.removeEventListener("abort", stop);
    await endProcess(child, hungUp);
    return reason;
  }
}
