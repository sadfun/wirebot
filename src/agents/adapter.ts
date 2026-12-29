/**
 * The agents' ACP adapters are programs of their own, which `bun run compile`
 * puts beside Wirebot's; a source checkout runs them from their npm packages.
 * They start the agents' programs, those of the packages too, or the ones that
 * `CODEX_PATH` and `CLAUDE_CODE_EXECUTABLE` name, as in the container image.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentCommand } from "../acp/process.js";
import { externalProcessEnvironment } from "../shared/environment.js";
import type { AgentProfile } from "./profiles.js";

/** How to start a profile's adapter, with `environment` added to what it inherits. */
export function adapterCommand(
  profile: AgentProfile,
  home: string,
  workspace: string,
  container: boolean,
  environment: Readonly<Record<string, string>>,
): AgentCommand {
  const env = externalProcessEnvironment({ ...environment, [profile.home.variable]: home });
  for (const [key, value] of Object.entries(profile.env?.(container) ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return { ...adapterProgram(profile.adapter, container), env, cwd: workspace };
}

function adapterProgram(
  adapter: string,
  container: boolean,
): Pick<AgentCommand, "command" | "args"> {
  // On the PATH of the container, whose Wirebot is started by a loader of its own: that is its execPath.
  if (container) return { command: adapter, args: [] };
  if (typeof WIREBOT_COMPILED !== "undefined") {
    return { command: join(dirname(process.execPath), adapter), args: [] };
  }
  const program = `../../node_modules/@agentclientprotocol/${adapter}/dist/index.js`;
  return {
    command: process.execPath,
    args: [fileURLToPath(new URL(program, import.meta.url))],
  };
}
