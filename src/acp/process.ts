/**
 * An ACP adapter's process. It runs in a process group of its own, so ending
 * it ends what it started too, such as the harness it drives.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { behindFence } from "../shared/process.js";

/** How to start an agent's ACP adapter. */
export interface AgentCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
}

const stopTimeoutMs = 5_000;
const pollMs = 50;

/** Start an adapter; each line it writes to stderr goes to `log`. */
export function startProcess(command: AgentCommand, log: (line: string) => void): ChildProcess {
  const child = spawn(...behindFence(command.command, command.args), {
    cwd: command.cwd,
    env: command.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  if (child.stderr !== null) {
    createInterface({ input: child.stderr }).on("line", (line) => {
      if (line.trim().length > 0) log(line);
    });
  }
  return child;
}

/**
 * End an adapter and everything in its group, and resolve once they are all
 * gone: a harness the adapter started can hold sessions open, and a new
 * adapter could not resume them until it exits. `asked`: the group was told
 * to end its own way already; it is only waited for, and killed at the
 * deadline.
 */
export async function endProcess(child: ChildProcess, asked = false): Promise<void> {
  const group = child.pid;
  if (group === undefined) return;
  if (!asked) signal(group, "SIGTERM");
  const killAt = Date.now() + stopTimeoutMs;
  // A process that outlives SIGKILL is a zombie whose parent does not reap it; stop waiting.
  const giveUpAt = killAt + stopTimeoutMs;
  while (alive(group) && Date.now() < giveUpAt) {
    if (Date.now() >= killAt) signal(group, "SIGKILL");
    await sleep(pollMs);
  }
}

function signal(group: number, name: NodeJS.Signals): void {
  try {
    process.kill(-group, name);
  } catch {
    // The group is gone already.
  }
}

function alive(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
