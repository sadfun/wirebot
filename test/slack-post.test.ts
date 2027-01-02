import { describe, expect, it } from "bun:test";
import type { SlackApi, SlackBody } from "../src/channels/slack/api.js";
import { SlackPoster } from "../src/channels/slack/post.js";
import { Logger } from "../src/shared/logger.js";

/** A poster in a Slack that answers a message with what `post` throws, and what stands there then. */
function poster(post: (body: SlackBody, stands: string[]) => void) {
  const stands: string[] = [];
  const api: Partial<SlackApi> = {
    postMessage: async (_place, body) => {
      post(body, stands);
      return String(stands.push(body.text));
    },
  };
  const place = { channel: "C1", threadTs: undefined };
  return { stands, slack: new SlackPoster(api as SlackApi, place, new Logger("error")) };
}

describe("posting in Slack", () => {
  it("does not post again what Slack may have taken", async () => {
    const { slack, stands } = poster(({ text }, posted) => {
      posted.push(text);
      throw new Error("A request error occurred", { cause: { code: "ECONNRESET" } });
    });

    await expect(slack.post("The answer")).rejects.toThrow("request error");
    expect(stands).toEqual(["The answer"]);
  });
});
