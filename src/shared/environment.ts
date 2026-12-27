import { bridgeOnlyEnvironmentKeys } from "../config/env.js";

/**
 * Build an environment for Codex/npm subprocesses: what Wirebot inherited,
 * without the bridge's variables, and `overrides` after the scrub, since
 * they set some of those anew: what this Wirebot tells its agents.
 */
export function externalProcessEnvironment(
  overrides: Readonly<NodeJS.ProcessEnv> = {},
): NodeJS.ProcessEnv {
  const inherited: NodeJS.ProcessEnv = { ...process.env };
  for (const key of bridgeOnlyEnvironmentKeys) delete inherited[key];
  return { ...inherited, ...overrides };
}

/** This computer's time zone, which schedules use unless given another. */
export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
