import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QuickTunnel } from "../src/miniapp/tunnel.js";
import { Logger } from "../src/shared/logger.js";

/** A made-up cloudflared: it gives an address, with its process in it, and stays. */
const cloudflared = `#!/bin/sh
echo "https://made-up-$$.trycloudflare.com" >&2
exec sleep 60
`;

const groupOf = async (pid: number): Promise<string> =>
  (await Bun.$`ps -o pgid= -p ${pid}`.text()).trim();

test("cloudflared ends with Wirebot, also when that is ended by its terminal", async () => {
  const folder = await mkdtemp(join(tmpdir(), "wirebot-tunnel-test-"));
  await writeFile(join(folder, "cloudflared"), cloudflared, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${folder}:${path}`;
  const tunnel = new QuickTunnel({ host: "127.0.0.1", port: 1, logger: new Logger("error") });
  try {
    await tunnel.start(() => undefined);
    const pid = Number(/made-up-(\d+)/u.exec(tunnel.url ?? "")?.[1]);
    // A terminal ends the group of processes it began, and no other.
    expect(await groupOf(pid)).toBe(await groupOf(process.pid));
    await tunnel.stop();
    expect(await groupOf(pid).catch(() => "")).toBe("");
  } finally {
    process.env.PATH = path;
    await tunnel.stop();
    await rm(folder, { recursive: true, force: true });
  }
});
