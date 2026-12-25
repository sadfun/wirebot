#!/usr/bin/env bun

import { errorMessage } from "../shared/errors.js";
import { wirebotVersion } from "../shared/version.js";

const usage = `Usage:
  wirebot start      Run Wirebot
  wirebot check      Start the providers and say whether they are signed in
  wirebot version`;

async function main(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    console.log(usage);
    return args.length === 0 ? 1 : 0;
  }

  switch (args[0]) {
    case "start": {
      if (args.length !== 1) throw new Error(usage);
      const { runWirebot } = await import("../index.js");
      await runWirebot();
      return 0;
    }
    case "check": {
      if (args.length !== 1) throw new Error(usage);
      const { checkAgents } = await import("./check.js");
      return await checkAgents();
    }
    case "version": {
      if (args.length !== 1) throw new Error(usage);
      console.log(wirebotVersion);
      return 0;
    }
    default:
      throw new Error(usage);
  }
}

// No top-level await: bytecode compilation requires a CommonJS-representable entry.
main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(errorMessage(error));
    process.exitCode = 1;
  },
);
