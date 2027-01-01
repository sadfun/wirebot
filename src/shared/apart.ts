/**
 * In the container, the agents and their services are kept from what is
 * Wirebot's own in /data: the settings and whom the owner let in, the events,
 * and the records of chats (docker/apart). Whoever asks an agent to change
 * these gets no further than the agent does.
 */
import { join } from "node:path";
import { runCommand } from "./process.js";

const wrapper = "apart";

/** The folders of /data that are Wirebot's own; docker/apart and docker/start name them too. */
export function ownFolders(dataDirectory: string): readonly string[] {
  return ["wirebot", "events", "records", "outbound"].map((name) => join(dataDirectory, name));
}

/** An agent's command as Wirebot starts it: in the container, apart from what is Wirebot's own. */
export function apart(
  container: boolean,
  command: string,
  args: readonly string[],
): { readonly command: string; readonly args: readonly string[] } {
  return container ? { command: wrapper, args: [command, ...args] } : { command, args };
}

/**
 * How far agents are in fact kept from a folder: not at all outside the
 * container or on a kernel without Landlock, and but for emptying its files on
 * one before Linux 6.2, whose Landlock knows nothing of that.
 */
export type Keeping = "whole" | "erasable" | "none";

export async function keptApart(container: boolean, folder: string): Promise<Keeping> {
  if (!container) return "none";
  // A name nobody can have taken: a folder that is there already would pass for a refusal.
  const probe = join(folder, crypto.randomUUID());
  const { command, args } = apart(container, "/wirebot/boot/sh", ["-c", askLandlock, "sh", probe]);
  const answer = await runCommand(command, args, { cwd: "/" }).catch(() => undefined);
  if (answer === undefined) return "none";
  return answer.stdout.includes("whole") ? "whole" : "erasable";
}

/** Fails where a folder can be made; says whether Landlock can forbid to empty a file too. */
const askLandlock = `
if /wirebot/boot/mkdir "$1" 2>/dev/null; then /wirebot/boot/rm -r "$1"; exit 1; fi
cd /wirebot/boot
if ./ld.so --library-path . ./setpriv --no-new-privs --landlock-access fs:truncate ./true 2>/dev/null
then echo whole; fi`;
