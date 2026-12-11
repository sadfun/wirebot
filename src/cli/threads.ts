import { text } from "node:stream/consumers";
import { CodexRpcError } from "../codex/rpc.js";
import type { ThreadReadResponse } from "../generated/codex/v2/ThreadReadResponse.js";
import type { ThreadSampleResponse } from "../generated/codex/v2/ThreadSampleResponse.js";
import type { ThreadSearchResponse } from "../generated/codex/v2/ThreadSearchResponse.js";
import type { ThreadSectionListResponse } from "../generated/codex/v2/ThreadSectionListResponse.js";
import type { ThreadTurnsListResponse } from "../generated/codex/v2/ThreadTurnsListResponse.js";
import { deferred, withTimeout } from "../shared/async.js";
import { withServer } from "./server.js";

// Provisional matches and sampled text may be discarded by Codex. Only print final data on stdout.
export async function threads(args: readonly string[]): Promise<void> {
  const [action, value, extra] = args;
  if (action === "search" && value?.trim() && args.length <= 3) {
    return await withServer(async (rpc) => {
      let count = 0;
      const result = await rpc.request<ThreadSearchResponse>(
        {
          method: "thread/search/stream",
          params: {
            searchTerm: value,
            sourceKinds: ["appServer", "cli", "vscode"],
            ...(extra ? { cursor: extra } : {}),
          },
        },
        (event) => {
          if (event.method !== "thread/search/partial") return;
          count += event.params.data.length;
          if (process.stderr.isTTY) console.error(`Searching… ${count} provisional matches`);
        },
      );
      console.log(
        JSON.stringify(
          {
            data: result.data.map(({ thread, snippet }) => ({
              threadId: thread.id,
              name: thread.name,
              section: thread.section,
              snippet,
            })),
            nextCursor: result.nextCursor,
          },
          null,
          2,
        ),
      );
    });
  }
  if (action === "sample" && value && args.length === 2) {
    const prompt = (await text(process.stdin)).trim();
    if (!prompt) throw new Error("Supply a sample prompt on stdin");
    return await withServer(async (rpc) => {
      const threadId = value;
      await rpc.request({ method: "thread/resume", params: { threadId, excludeTurns: true } });
      const { data } = await rpc.request<ThreadTurnsListResponse>({
        method: "thread/turns/list",
        params: { threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" },
      });
      const latest = data[0];
      if (!latest || latest.status === "inProgress") throw new Error("A finished turn is required");
      let length = 0;
      let sample: ThreadSampleResponse;
      try {
        sample = await rpc.request<ThreadSampleResponse>(
          {
            method: "thread/sample",
            params: { threadId, expectedTurnId: latest.id, prompt, stream: true },
          },
          (event) => {
            if (event.method !== "thread/sample/textDelta" || !process.stderr.isTTY) return;
            length += event.params.delta.length;
            process.stderr.write(`\rSampling… ${length} characters`);
          },
        );
      } catch (error) {
        // The pinned app-server enforces SAMPLE_TIMEOUT before the transport deadline.
        if (error instanceof CodexRpcError && error.message === "sample timed out") {
          throw new Error(
            "Codex reached its 30-second sample limit. Try a shorter prompt or use a regular turn.",
          );
        }
        throw error;
      } finally {
        if (length) console.error();
      }
      if (sample.text === null) throw new Error("Codex returned no usable sample");
      console.log(sample.text);
    });
  }
  if (action === "sections" && args.length <= 2) {
    return await withServer(async (rpc) => {
      const result = await rpc.request<ThreadSectionListResponse>({
        method: "threadSection/list",
        params: value ? { cursor: value } : {},
      });
      console.log(JSON.stringify(result, null, 2));
    });
  }
  if (action === "move" && value && extra && args.length === 3) {
    return await withServer(async (rpc) => {
      const params = { threadId: value, sectionId: extra === "-" ? null : extra };
      const changed = deferred<void>();
      const unsubscribe = rpc.onNotification((event) => {
        if (
          event.method === "thread/section/changed" &&
          event.params.threadId === value &&
          event.params.sectionId === params.sectionId
        )
          changed.resolve();
      });
      try {
        await rpc.request({ method: "thread/section/move", params });
        // The broadcast may follow the RPC reply. Verify the destination if it was missed.
        await withTimeout(changed.promise, 1000, "Section change was not broadcast").catch(
          async () => {
            const { thread } = await rpc.request<ThreadReadResponse>({
              method: "thread/read",
              params: { threadId: value },
            });
            if ((thread.section?.id ?? null) !== params.sectionId)
              throw new Error("Thread section changed concurrently");
          },
        );
        console.log(JSON.stringify(params));
      } finally {
        unsubscribe();
      }
    });
  }
  throw new Error("Expected threads search, sample, sections or move. See wirebot --help.");
}
