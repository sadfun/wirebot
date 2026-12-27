import { dlopen } from "bun:ffi";

const PR_SET_DUMPABLE = 4;

/**
 * Close this process's memory and `/proc/<pid>/environ`, where the messengers'
 * tokens are, to every process without the kernel's special leave, and the
 * latter to this one too: a file an agent has Wirebot send may be a link to
 * it. Linux only.
 */
export function closeOwnMemory(): void {
  const libc = dlopen("libc.so.6", {
    prctl: { args: ["int", "u64", "u64", "u64", "u64"], returns: "int" },
  });
  if (libc.symbols.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) !== 0) {
    throw new Error("The kernel did not close Wirebot's memory to the agents");
  }
}
