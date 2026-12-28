import { dlopen } from "bun:ffi";
import { messengerTokenKeys } from "../config/env.js";

const PR_SET_DUMPABLE = 4;

/**
 * Keep the messengers' tokens from the agents, who run as Wirebot's own user
 * and may become root. The kernel closes this process's memory to all without
 * CAP_SYS_PTRACE, which no agent has (docker/as-agent). The environment it was
 * started with stays open to Wirebot itself, and a file an agent has it send
 * may be a link to `/proc/self/environ`: there the tokens are blanked. Call it
 * once the tokens are read, and before any program is started. Linux only.
 */
export function closeOwnMemory(): void {
  const { symbols: libc } = dlopen("libc.so.6", {
    prctl: { args: ["int", "u64", "u64", "u64", "u64"], returns: "int" },
    getenv: { args: ["ptr"], returns: "ptr" },
    strlen: { args: ["ptr"], returns: "int" },
    memset: { args: ["ptr", "int", "u64"], returns: "ptr" },
  });
  if (libc.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) !== 0) {
    throw new Error("The kernel did not close Wirebot's memory to the agents");
  }
  for (const key of messengerTokenKeys) {
    const token = libc.getenv(Buffer.from(`${key}\0`));
    if (token !== null) libc.memset(token, 0, libc.strlen(token) ?? 0);
  }
}
