import { bridgeOnlyEnvironmentKeys } from "../config/env.js";

/** Where docker/start has Wirebot look for certificate authorities, and there are none. */
const noAuthorities = "/wirebot/none";
/** The folder of those that came with the container's image, which no agent can add its own to. */
const imageAuthorities = "/wirebot/authorities";

/**
 * Build an environment for Codex/npm subprocesses: what Wirebot inherited,
 * without the bridge's variables, and `overrides` after the scrub, since
 * they set some of those anew: what this Wirebot tells its agents. They trust
 * the system's certificate authorities.
 */
export function externalProcessEnvironment(
  overrides: Readonly<NodeJS.ProcessEnv> = {},
): NodeJS.ProcessEnv {
  const inherited: NodeJS.ProcessEnv = { ...process.env };
  for (const key of bridgeOnlyEnvironmentKeys) delete inherited[key];
  for (const key of ["SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    if (inherited[key] === noAuthorities) delete inherited[key];
  }
  return { ...inherited, ...overrides };
}

/**
 * The same for what Wirebot starts for itself and is to trust as Wirebot does:
 * in the container the image's own authorities and those the owner named. An
 * agent that adds one to the system, and a name to its hosts, would stand
 * between it and the network.
 */
export function trustedEnvironment(): NodeJS.ProcessEnv {
  const environment = externalProcessEnvironment();
  if (environment.WIREBOT_CONTAINER !== "1") return environment;
  // Left out or empty, either would mean the system's.
  const { SSL_CERT_FILE: file, SSL_CERT_DIR: folder } = environment;
  return {
    ...environment,
    SSL_CERT_FILE: file || noAuthorities,
    SSL_CERT_DIR: [folder, imageAuthorities].filter(Boolean).join(":"),
  };
}

/** This computer's time zone, which schedules use unless given another. */
export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
