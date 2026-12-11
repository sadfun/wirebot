/** Exercise the compiled CLI and a real pinned app-server against a loopback Responses fixture. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CodexConfigService } from "../src/codex/config-service.js";
import { CodexAppServer } from "../src/codex/rpc.js";
import { CodexService } from "../src/codex/service.js";
import { silentStream } from "../src/codex/thread-session.js";
import { CodexToolchainManager, pinnedCodexVersion } from "../src/codex/toolchain.js";
import { ConversationStore } from "../src/core/conversation-store.js";
import { withTimeout } from "../src/shared/async.js";
import { Logger } from "../src/shared/logger.js";
import { wirebotVersion } from "../src/shared/version.js";

const logger = new Logger("warn");
const toolchains = resolve(".wirebot/toolchains");
const binary = await new CodexToolchainManager(toolchains, logger).ensureVersion(
  pinnedCodexVersion,
);
const data = await mkdtemp(join(tmpdir(), "wirebot-smoke-"));
const workspace = join(data, "workspace");
const reply = "Wirebot test reply";

function cli(args: string[], input = ""): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    const child = execFile(
      resolve("dist/wirebot"),
      args,
      {
        timeout: 30000,
        env: {
          ...process.env,
          WIREBOT_DATA_DIR: data,
          CODEX_WORKSPACE: workspace,
          WIREBOT_TOOLCHAINS_DIR: toolchains,
        },
      },
      (error, stdout) => (error ? reject(error) : resolveOutput(stdout.trim())),
    );
    child.stdin?.end(input);
  });
}

let calls = 0;
let requests = 0;
let toolOutput: unknown;
const endpoint = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  maxRequestBodySize: 8 * 1024 * 1024,
  async fetch(request) {
    if (new URL(request.url).pathname !== "/v1/responses")
      return new Response(null, { status: 404 });
    requests++;
    if (requests === 2) {
      const body = (await request.json()) as {
        input: { type: string; call_id?: string; output?: unknown }[];
      };
      toolOutput = body.input.find(
        (row) => row.type === "function_call_output" && row.call_id === "call_1",
      )?.output;
    }
    const tool = requests === 1;
    const item = tool
      ? {
          type: "function_call",
          id: "fc_1",
          call_id: "call_1",
          name: "example",
          arguments: "{}",
          status: "completed",
        }
      : {
          type: "message",
          id: "msg_1",
          role: "assistant",
          phase: "final_answer",
          status: "completed",
          content: [{ type: "output_text", text: reply, annotations: [] }],
        };
    const id = `resp_${requests}`;
    const events = [
      { type: "response.created", response: { id } },
      ...(tool
        ? []
        : [
            {
              type: "response.output_item.added",
              output_index: 0,
              item: { ...item, content: [], status: "in_progress" },
            },
            {
              type: "response.output_text.delta",
              delta: reply,
              output_index: 0,
              content_index: 0,
              item_id: item.id,
            },
          ]),
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: { id, status: "completed", output: [item] },
      },
    ];
    return new Response(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "Content-Type": "text/event-stream" } },
    );
  },
});
const rpc = new CodexAppServer(binary, workspace, join(data, "codex-home"), wirebotVersion, logger);
try {
  const { id } = JSON.parse(
    await cli(
      ["providers", "write"],
      JSON.stringify({
        type: "customGateway",
        name: "Loopback",
        baseUrl: `http://127.0.0.1:${endpoint.port}/v1`,
      }),
    ),
  );
  await cli(["providers", "default", id]);
  assert.equal(JSON.parse(await cli(["providers", "list"])).defaultProviderId, id);
  const store = new ConversationStore(join(data, "conversations.json"), logger);
  const service = new CodexService(rpc, store, workspace, workspace, workspace, logger);
  await rpc.start();
  const config = await new CodexConfigService(rpc, workspace).read();
  assert.equal(config.capabilities.modelProviders.find((p) => p.isDefault)?.id, id);
  service.registerDynamicTool({
    spec: {
      type: "function",
      name: "example",
      description: "A test tool",
      inputSchema: { type: "object", properties: {} },
      outputSchema: { type: "object" },
    },
    execute: async () => {
      calls++;
      return { ok: true };
    },
  });
  const messages: string[] = [];
  const deltas: string[] = [];
  await withTimeout(
    service.runTurn(
      "test",
      "telegram",
      "Hello",
      {
        createStream: () => ({
          ...silentStream,
          appendFinal: (delta) => {
            deltas.push(delta);
          },
          complete: async (text) => {
            messages.push(text);
          },
          fail: async (error) => {
            messages.push(error);
          },
        }),
        askChoice: async () => "decline",
        sendText: async () => {},
      },
      false,
      [],
      {},
    ),
    30000,
    "Turn timed out",
  );
  assert.equal(calls, 1);
  assert.equal(toolOutput, JSON.stringify({ ok: true }));
  assert.deepEqual(messages, [reply]);
  assert.equal(deltas.join(""), reply);
  const threadId = store.get("test");
  assert.ok(threadId);
  await rpc.stop();
  const matches = JSON.parse(await cli(["threads", "search", "Wirebot"]));
  assert.equal(matches.data[0]?.threadId, threadId);
  assert.equal(await cli(["threads", "sample", threadId], "Summarize"), reply);
  await cli(["threads", "move", threadId, "-"]);
  console.log(`Wirebot ${wirebotVersion} passed the Codex ${pinnedCodexVersion} smoke test.`);
} finally {
  await rpc.stop();
  await endpoint.stop(true);
  await rm(data, { recursive: true, force: true });
}
