import { describe, expect, it } from "bun:test";
import { DraftReplyStream } from "../src/channels/draft-stream.js";
import { splitMarkdown } from "../src/channels/markdown.js";
import { postReply } from "../src/channels/post-reply.js";
import type { LostFile, OutboundAttachment, ProgressSnapshot } from "../src/core/channel.js";
import { Logger } from "../src/shared/logger.js";

class RecordingDraftStream extends DraftReplyStream {
  public readonly posts: string[] = [];
  public readonly updates: string[] = [];
  public readonly deletions: string[] = [];
  /** The files each message carried, by its text. */
  public readonly files: [string, string[]][] = [];
  /** Names of files the messenger refuses. */
  public refused: readonly string[] = [];
  /** Whether the messenger takes nothing at all. */
  public isAway = false;
  public initialPost = Promise.resolve("message-1");
  public failDeletion = false;

  readonly #limit: number;

  public constructor(limit = 100) {
    super(new Logger("error"), "Test", 1_500, (error) => String(error).includes("away"));
    this.#limit = limit;
  }

  protected async postInitial(progress: string): Promise<string> {
    this.posts.push(progress);
    return await this.initialPost;
  }

  protected async update(_messageId: string, progress: string): Promise<void> {
    this.updates.push(progress);
  }

  protected async remove(messageId: string): Promise<void> {
    this.deletions.push(messageId);
    if (this.failDeletion) throw new Error("delete failed");
  }

  protected async deliver(
    text: string,
    files: readonly OutboundAttachment[],
  ): Promise<readonly LostFile[]> {
    return await postReply(
      { texts: splitMarkdown(text, this.#limit), files },
      {
        filesPerMessage: 2,
        post: async (part, attached) => await this.post(part, attached),
        logger: this.logger,
      },
    );
  }

  private async post(text: string, files: readonly OutboundAttachment[]): Promise<[]> {
    if (this.isAway || files.some((file) => this.refused.includes(file.filename))) {
      throw new Error("refused");
    }
    this.posts.push(text);
    if (files.length > 0) this.files.push([text, files.map((file) => file.filename)]);
    return [];
  }
}

/** What a reply shows first. */
const thinking: ProgressSnapshot = { actions: [], plan: [] };

function attachments(...names: readonly string[]): readonly OutboundAttachment[] {
  return names.map((filename) => ({ path: `/tmp/${filename}`, filename, size: 1 }));
}

describe("DraftReplyStream", () => {
  it("posts the final answer as a new message and deletes the thinking block", async () => {
    const stream = new RecordingDraftStream();

    stream.show(thinking);
    expect(stream.posts).toEqual(["▌ Thinking…"]);

    await stream.complete("Finished");
    expect(stream.updates).toEqual([]);
    expect(stream.posts).toEqual(["▌ Thinking…", "Finished"]);
    expect(stream.deletions).toEqual(["message-1"]);
  });

  it("keeps the thinking placeholder until the complete answer is available", async () => {
    const stream = new RecordingDraftStream();

    stream.show(thinking);
    stream.show({ ...thinking, answer: "Working answer" });

    expect(stream.posts).toEqual(["▌ Thinking…"]);
    expect(stream.updates).toEqual([]);
  });

  it("shows the next progress when the first surely was not posted, and none when it may have been", async () => {
    for (const [failure, shown] of [
      ["away", ["▌ Reading"]],
      ["no answer", []],
    ] as const) {
      const stream = new RecordingDraftStream();
      stream.initialPost = Promise.reject(new Error(failure));

      stream.show(thinking);
      await Bun.sleep(1);
      stream.initialPost = Promise.resolve("message-2");
      stream.show({ ...thinking, summary: "Reading" });
      await stream.complete("Finished");

      expect(stream.posts).toEqual(["▌ Thinking…", ...shown, "Finished"]);
      expect(stream.deletions).toEqual(shown.map(() => "message-2"));
    }
  });

  it("deletes progress when a turn ends without an answer", async () => {
    const stream = new RecordingDraftStream();

    stream.show(thinking);
    stream.show({ ...thinking, summary: "Waiting for input" });
    await stream.complete("");
    await stream.complete("");
    stream.show({ ...thinking, summary: "Late progress" });

    expect(stream.deletions).toEqual(["message-1"]);
    expect(stream.updates).toEqual([]);
    expect(stream.posts).toEqual(["▌ Thinking…"]);
  });

  it("waits for the initial post before deleting and still delivers attachments on deletion failure", async () => {
    const stream = new RecordingDraftStream();
    const initialPost = Promise.withResolvers<string>();
    stream.initialPost = initialPost.promise;
    stream.failDeletion = true;

    stream.show(thinking);
    const completing = stream.complete("", attachments("report.pdf"));
    expect(stream.deletions).toEqual([]);
    initialPost.resolve("late-message");
    await completing;

    expect(stream.deletions).toEqual(["late-message"]);
    expect(stream.files).toEqual([["", ["report.pdf"]]]);
    expect(stream.updates).toEqual([]);
    expect(stream.posts).toEqual(["▌ Thinking…", ""]);
  });

  it("sends the files with the end of the text, and those that do not fit after it", async () => {
    const stream = new RecordingDraftStream(10);

    await stream.complete("1234567890abc", attachments("a.png", "b.png", "c.png"));

    expect(stream.posts).toEqual(["1234567890", "abc", ""]);
    expect(stream.files).toEqual([
      ["abc", ["a.png", "b.png"]],
      ["", ["c.png"]],
    ]);
  });

  it("loses neither the text nor the other files to one that cannot go", async () => {
    const stream = new RecordingDraftStream();
    stream.refused = ["huge.zip"];

    await stream.complete("Done", attachments("a.png", "huge.zip"));

    expect(stream.posts).toEqual(["Done", "", "⚠️ Could not attach huge.zip."]);
    expect(stream.files).toEqual([["", ["a.png"]]]);
  });

  it("fails when nothing could be posted, and takes the progress away", async () => {
    const stream = new RecordingDraftStream();
    stream.show(thinking);
    stream.isAway = true;

    await expect(stream.complete("Done", attachments("a.png"))).rejects.toThrow("refused");
    stream.isAway = false;
    await stream.complete("Error: refused");

    expect(stream.posts).toEqual(["▌ Thinking…", "Error: refused"]);
    expect(stream.deletions).toEqual(["message-1"]);
  });

  it("sends nothing for an empty answer without a progress message", async () => {
    const stream = new RecordingDraftStream();

    await stream.complete("");

    expect(stream.deletions).toEqual([]);
    expect(stream.updates).toEqual([]);
    expect(stream.posts).toEqual([]);
  });
});

describe("postReply", () => {
  it("knows the message with the end of the text, however alike the others are", async () => {
    const posts: [string, number, boolean][] = [];

    await postReply(
      { texts: ["same", "same"], files: attachments("a.png", "b.png") },
      {
        filesPerMessage: 10,
        post: async (text, files, isEnd) => {
          if (text.length > 0 && files.length > 0) throw new Error("refused");
          posts.push([text, files.length, isEnd]);
          return [];
        },
        logger: new Logger("error"),
      },
    );

    expect(posts).toEqual([
      ["same", 0, false],
      ["same", 0, true],
      ["", 1, false],
      ["", 1, false],
    ]);
  });

  it("posts nothing about an answer that was lost whole, which fails instead", async () => {
    const posts: string[] = [];
    const posting = postReply(
      { texts: ["Done"], files: [] },
      {
        filesPerMessage: 10,
        post: async (text) => {
          if (text === "Done") throw new Error("refused");
          posts.push(text);
          return [];
        },
        logger: new Logger("error"),
      },
    );

    await expect(posting).rejects.toThrow("refused");
    expect(posts).toEqual([]);
  });
});
