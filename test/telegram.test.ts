import { describe, expect, it } from "bun:test";
import { type Api, HttpError } from "grammy";
import type { Update } from "grammy/types";
import type { ChannelParts } from "../src/channels/parts.js";
import { TelegramChannel } from "../src/channels/telegram/channel.js";
import { TelegramPoster } from "../src/channels/telegram/poster.js";
import { TelegramReceiver } from "../src/channels/telegram/receiver.js";
import type { TelegramConfig } from "../src/config/env.js";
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

  it("makes no sound where it is not to", async () => {
    const sounds: unknown[] = [];
    const sendRichMessage = async (_chat: number, _message: object, options?: object) => {
      sounds.push(options);
      return { message_id: 1 };
    };
    const place = { chatId: 1, destination: { kind: "topic", messageThreadId: 2 } } as const;
    const poster = new TelegramPoster({ sendRichMessage } as unknown as Api, 50, logger);
    await poster.post({ ...place, silent: true }, { text: "FYI", attachments: [] });
    await poster.post(place, { text: "Look", attachments: [] });
    expect(sounds).toEqual([
      expect.objectContaining({ message_thread_id: 2, disable_notification: true }),
      expect.not.objectContaining({ disable_notification: true }),
    ]);
  });
});

describe("what Telegram brings", () => {
  it("is heard once each, whatever cuts a poll short, and a stop waits for no poll", async () => {
    const refusal = (error_code: number, description: string) => () =>
      Response.json({ ok: false, error_code, description }, { status: error_code });
    const bring = (update_id: number) => () =>
      Response.json({ ok: true, result: [{ update_id, edited_message: { message_id: 1 } }] });
    const polls = [
      bring(1),
      refusal(409, "Conflict: terminated by other getUpdates request"),
      bring(2),
      refusal(502, "Bad Gateway"),
      refusal(401, "Unauthorized"),
      bring(3),
    ];
    const offsets: unknown[] = [];
    const held = Promise.withResolvers<void>();
    const telegram = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.url.endsWith("/getMe")) {
          return Response.json({ ok: true, result: { id: 9, username: "bot" } });
        }
        if (!request.url.endsWith("/getUpdates")) return Response.json({ ok: true, result: true });
        offsets.push(((await request.json()) as { offset: number }).offset);
        const answer = polls.shift();
        if (answer !== undefined) return answer();
        held.resolve();
        return await new Promise<Response>(() => undefined);
      },
    });
    const heard: number[] = [];
    const warned: string[] = [];
    const journal = {
      hold: ({ update_id }: Update) => {
        heard.push(update_id);
        return () => undefined;
      },
      settled: async () => undefined,
    };
    const parts = {
      access: {},
      journal,
      logger: {
        info: () => undefined,
        warn: (_message: string, { error }: { error: Error }) => void warned.push(error.message),
      },
    } as unknown as ChannelParts;
    const config = { botToken: "9:x", apiBase: telegram.url.origin } as TelegramConfig;
    const channel = new TelegramChannel(config, parts);
    try {
      await channel.start(
        { settled: async () => undefined } as unknown as Inbox,
        new AbortController().signal,
      );
      await held.promise;
      await channel.stop();
    } finally {
      await telegram.stop(true);
    }
    expect(heard).toEqual([1, 2, 3]);
    expect(offsets).toEqual([0, 2, 2, 3, 3, 3, 4]);
    expect(warned).toEqual([
      expect.stringContaining("terminated by other getUpdates request"),
      expect.stringContaining("Bad Gateway"),
      expect.stringContaining("revoked in BotFather"),
    ]);
  });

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
