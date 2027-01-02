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
import type { AppConfig } from "../config/env.js";
import { externalProcessEnvironment } from "../shared/environment.js";
import type { Logger } from "../shared/logger.js";

const runsvdir = "runsvdir";
const restartPauseMs = 2_000;

/**
 * Supervise the services of `<dataDirectory>/services`, each started with
 * `environment` and `SVDIR`; undefined where runit is not installed.
 */
export async function startServices(
  { dataDirectory, container }: Pick<AppConfig, "dataDirectory" | "container">,
  environment: Readonly<Record<string, string>>,
  logger: Logger,
): Promise<{ readonly directory: string; stop(): Promise<void> } | undefined> {
  if (Bun.which(runsvdir) === null) return undefined;
  const directory = join(dataDirectory, "services");
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  } catch (error) {
    // The agents write there: what they left in its place must not keep Wirebot from starting.
    logger.warn("The agents' services have no folder; nothing supervises them", {
      directory,
      error,
    });
    return undefined;
  }
  // As the agents, what runs here cannot change Wirebot's settings in the container (docker/apart).
  const command = [...(container ? ["apart"] : []), runsvdir, directory];
  const env = externalProcessEnvironment({ ...environment, SVDIR: directory });
  const stopping = new AbortController();
  const running = keepRunning(command, env, stopping.signal, logger);
  logger.info("runit supervises the agents' services", { directory });
  return {
    directory,
    // runsvdir is hung up, and each runsv TERMs its service once and closes its log after it;
    // what is left after 5 s is killed.
    stop: async () => {
      stopping.abort();
      await running;
    },
  };
}

async function keepRunning(
  command: readonly string[],
  env: NodeJS.ProcessEnv,
  stopping: AbortSignal,
  logger: Logger,
): Promise<void> {
  while (!stopping.aborted) {
    const reason = await supervise(command, env, stopping);
    if (stopping.aborted) return;
    logger.warn("runsvdir ended; Wirebot starts it again after a pause", {
      reason,
      pauseMs: restartPauseMs,
    });
    await sleep(restartPauseMs, undefined, { signal: stopping }).catch(() => undefined);
  }
}

/**
 * Runs runsvdir until it ends or Wirebot stops, and says how it ended. Either
 * way its whole process group is ended then, killed if need be: its runsv
 * processes stay in it (no `-P`), and one that outlived runsvdir would keep
 * its service, out of reach of the next runsvdir and of Wirebot's stop. After
 * a crash the group is TERMed, and each runsv stops its service and exits.
 */
async function supervise(
  [command = "", ...args]: readonly string[],
  env: NodeJS.ProcessEnv,
  stopping: AbortSignal,
): Promise<string> {
  // A group of its own: a Ctrl-C in Wirebot's terminal reaches the services only through Wirebot.
  const child = spawn(command, args, { env, stdio: "ignore", detached: true });
  const ended = Promise.withResolvers<string>();
  child.once("error", (error) => ended.resolve(`runsvdir failed: ${error.message}`));
  child.once("exit", (code, by) => ended.resolve(`runsvdir exited (${by ?? code})`));
  // Hung up, runsvdir has each runsv stop its service as runit does: a second TERM from Wirebot
  // would cut short a service's own graceful stop, and its log's last lines.
  let hungUp = false;
  const stop = (): void => {
    hungUp = child.kill("SIGHUP");
    ended.resolve("Wirebot stops");
  };
  stopping.addEventListener("abort", stop, { once: true });
  const reason = await ended.promise;
  stopping.removeEventListener("abort", stop);
  await endProcess(child, hungUp);
  return reason;
}
