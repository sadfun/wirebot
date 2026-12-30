/**
 * `wirebot check`: start every agent Wirebot runs and say whether it is
 * signed in, without connecting a messenger. It proves the agents' adapters
 * run where Wirebot is installed.
 */
import { loadAppConfig } from "../config/env.js";
import { accountSummary } from "../core/sign-in.js";
import { errorMessage } from "../shared/errors.js";
import { Logger } from "../shared/logger.js";
import { closeOwnMemory } from "../shared/own-memory.js";
import { workspaceConfig } from "../workspaces/config.js";
import { mainWorkspace } from "../workspaces/store.js";
import { createAgents } from "../workspaces/workspace.js";

export async function checkAgents(): Promise<number> {
  const config = loadAppConfig();
  if (config.container) closeOwnMemory();
  const main = await workspaceConfig(config, {
    stored: () => mainWorkspace,
    messengers: config,
    isolated: config.isolation === "on",
    slot: 0,
  });
  // No messenger is connected, so the agents are given none of their APIs.
  const logger = new Logger("warn", { service: "wirebot" });
  const agents = await createAgents(main, logger, main.environment);
  try {
    const results = await Promise.all(
      agents.list().map(async (agent) => {
        try {
          const { info } = await agent.initialize();
          const status = await agent.authStatus();
          const summary = accountSummary({ state: status.state });
          console.log(`${agent.name} (${info.name} ${info.version}): ${summary}.`);
          return true;
        } catch (error) {
          console.log(`${agent.name}: did not start: ${errorMessage(error)}`);
          return false;
        }
      }),
    );
    return results.every(Boolean) ? 0 : 1;
  } finally {
    await agents.stop();
  }
}
