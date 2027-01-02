import { describe, expect, it } from "bun:test";
import type { SlackApi, SlackBody } from "../src/channels/slack/api.js";
import { SlackPoster } from "../src/channels/slack/post.js";
import { Logger } from "../src/shared/logger.js";

/** A poster in a Slack that answers a message with what `post` throws, and what stands there then. */
function poster(post: (body: SlackBody, stands: string[]) => void, ping = async () => {}) {
  const stands: string[] = [];
  const filesOn: string[] = [];
  const api: Partial<SlackApi> = {
    ping,
    postMessage: async (_place, body) => {
      post(body, stands);
      return String(stands.push(body.text));
    },
    updateMessage: async (_channel, ts) => void filesOn.push(ts),
    uploadFile: async () => "F1",
    completeUploads: async () => undefined,
  };
  const place = { channel: "C1", threadTs: undefined };
  return { stands, filesOn, slack: new SlackPoster(api as SlackApi, place, new Logger("error")) };
}

function refusal(error: string): Error {
  return Object.assign(new Error(error), { data: { ok: false, error } });
}

describe("posting in Slack", () => {
  it("posts as plain text what Slack will not draw, and a part it refuses holds up no other", async () => {
    const { slack, stands, filesOn } = poster(({ text, blocks }) => {
      if (blocks?.[0]?.type === "markdown") throw refusal("invalid_blocks");
      if (text.startsWith("b")) throw refusal("msg_too_long");
    });

    await slack.post(["a", "b", "c"].map((letter) => letter.repeat(2_800)).join("\n\n"), [
      { path: "/tmp/a.txt", filename: "a.txt", size: 1 },
    ]);

    expect(stands).toEqual([
      "a".repeat(2_800),
      "c".repeat(2_800),
      "⚠️ 1 part of the reply could not be delivered.",
    ]);
    expect(filesOn).toEqual(["2"]);
  });

  it("does not post again what Slack may have taken, and says nothing more until Slack answers", async () => {
    let breaks = 2;
    const goThrough = (): void => {
      if (breaks === 0) return;
      breaks -= 1;
      throw new Error("A request error occurred", { cause: { code: "ECONNRESET" } });
    };
    const { slack, stands } = poster(
      ({ text }, posted) => {
        if (breaks > 0) posted.push(text);
        goThrough();
      },
      async () => goThrough(),
    );

    await expect(slack.post("The answer")).rejects.toThrow("request error");
    expect(stands).toEqual(["The answer"]);
    await slack.post("It was lost");
    expect(stands).toEqual(["The answer", "It was lost"]);
  });
});
