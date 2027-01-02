import { describe, expect, it } from "bun:test";
import { type Api, HttpError } from "grammy";
import type { Update } from "grammy/types";
import { TelegramPoster } from "../src/channels/telegram/poster.js";
import { TelegramReceiver } from "../src/channels/telegram/receiver.js";
import type { Access } from "../src/core/access.js";
import type { Inbox } from "../src/core/channel.js";
import { Logger } from "../src/shared/logger.js";

const logger = new Logger("error");

describe("posting in Telegram", () => {
  it("says an answer once more when the connection broke on it, and not before Telegram answers", async () => {
    const calls: string[] = [];
    const call = (method: string) => async () => {
      calls.push(method);
      if (calls.length < 3) throw new HttpError("cut", new Error("ECONNRESET"));
      return { message_id: 1 };
    };
    const api = { sendRichMessage: call("say"), getMe: call("ask") } as unknown as Api;
    const place = { chatId: 1, destination: { kind: "chat" } } as const;

    await new TelegramPoster(api, 50, logger).post(place, { text: "Done", attachments: [] });
    expect(calls).toEqual(["say", "ask", "ask", "say"]);
  });
});

describe("what Telegram brings", () => {
  it("keeps a group's album before a stop that comes while only its first item is there", async () => {
    const came: string[] = [];
    const taken: string[] = [];
    const inbox: Partial<Inbox> = {
      awaits: () => false,
      // Each is taken back at once, as by a stop.
      take: async (_chat, _read, options) =>
        void came.push(options?.isUrgent === true ? "stop" : "album"),
    };
    const receiver = new TelegramReceiver({
      inbox: inbox as Inbox,
      botUsername: "bot",
      access: { letsIn: () => true } as unknown as Access,
      files: {} as never,
      answering: {} as never,
      logger,
    });
    const bring = async (id: string, said: object): Promise<void> => {
      const from = { id: 7, is_bot: false, first_name: "Ann" };
      const message = { message_id: 1, date: 1, chat: { id: -1, type: "group" }, from, ...said };
      await receiver.take({ update_id: 1, message } as Update, () => taken.push(id));
    };
    const caption_entities = [{ type: "mention", offset: 0, length: 4 }];

    await Promise.all([
      bring("first item", { media_group_id: "A" }),
      bring("stop", { text: "/stop", entities: [{ type: "bot_command", offset: 0, length: 5 }] }),
      bring("second item", { media_group_id: "A", caption: "@bot look", caption_entities }),
    ]);
    expect(came).toEqual(["album", "stop"]);
    expect(taken).toEqual(["stop", "first item", "second item"]);
  });
});
