import { describe, expect, it } from "bun:test";
import type { Update } from "grammy/types";
import { TelegramReceiver } from "../src/channels/telegram/receiver.js";
import type { Access } from "../src/core/access.js";
import type { Inbox } from "../src/core/channel.js";
import { Logger } from "../src/shared/logger.js";

const logger = new Logger("error");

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
