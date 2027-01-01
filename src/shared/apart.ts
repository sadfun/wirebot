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

/** Whether agents are in fact kept from a folder: not outside the container, nor on a kernel without Landlock. */
export async function isKeptApart(container: boolean, folder: string): Promise<boolean> {
  if (!container) return false;
  // A name nobody can have taken: a folder that is there already would pass for a refusal.
  const probe = join(folder, crypto.randomUUID());
  const { command, args } = apart(container, "/wirebot/boot/sh", [
    "-c",
    'if /wirebot/boot/mkdir "$1" 2>/dev/null; then /wirebot/boot/rm -r "$1"; exit 1; fi',
    "sh",
    probe,
  ]);
  return await runCommand(command, args, { cwd: "/" }).then(
    () => true,
    () => false,
  );
}
