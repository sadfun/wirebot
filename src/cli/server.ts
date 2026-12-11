import { join, resolve } from "node:path";
import { CodexAppServer } from "../codex/rpc.js";
import { CodexToolchainManager, pinnedCodexVersion } from "../codex/toolchain.js";
import { ensureDirectory } from "../shared/fs.js";
import { Logger } from "../shared/logger.js";
import { wirebotVersion } from "../shared/version.js";

/** Use the same isolated home and pinned toolchain as the running bridge. */
export async function withServer(run: (rpc: CodexAppServer) => Promise<void>): Promise<void> {
  const data = resolve(process.env.WIREBOT_DATA_DIR ?? ".wirebot");
  const home = join(data, "codex-home");
  const workspace = resolve(process.env.CODEX_WORKSPACE ?? ".wirebot/workspace");
  const logger = new Logger("warn");
  const toolchains = new CodexToolchainManager(
    resolve(process.env.WIREBOT_TOOLCHAINS_DIR ?? join(data, "toolchains")),
    logger,
  );
  const binary = await toolchains.ensureVersion(pinnedCodexVersion);
  await Promise.all([ensureDirectory(home), ensureDirectory(workspace)]);
  const rpc = new CodexAppServer(binary, workspace, home, wirebotVersion, logger);
  try {
    await rpc.start();
    await run(rpc);
  } finally {
    await rpc.stop();
  }
}
