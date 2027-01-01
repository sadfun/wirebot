/** The Telegram connector against a Bot API of its own, which says what the tests need. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { decodeCommandAction, encodeCommandAction } from "../src/channels/command-actions.js";
import { Journal } from "../src/channels/journal.js";
import { TelegramChannel } from "../src/channels/telegram/channel.js";
import type { TelegramPlace } from "../src/channels/telegram/place.js";
import { telegramDeliveryTarget } from "../src/channels/telegram/references.js";
import { Access, type Subject } from "../src/core/access.js";
import type { InboundMessage, Inbox, ProviderReference } from "../src/core/channel.js";
import { notLetInText } from "../src/core/commands.js";
import { WirebotSettingsStore } from "../src/core/settings-store.js";
import { miniAppKey } from "../src/miniapp/auth.js";
import { telegramApi } from "../src/native/telegram.js";
import { Logger } from "../src/shared/logger.js";
import type { Database } from "../src/storage/database.js";
import { openStorage } from "../src/storage/schema.js";

type Json = Record<string, unknown>;

interface Call {
  readonly method: string;
  readonly payload: Json;
}

const token = "123456:TEST_BOT_TOKEN_OF_NO_BOT";
const bot = { id: 123456, is_bot: true, first_name: "Wirebot", username: "wire_bot" };
const olga = { id: 10001, is_bot: false, first_name: "Olga" };
const anna = { id: 10002, is_bot: false, first_name: "Anna", last_name: "K", username: "anna" };
const boris = { id: 10003, is_bot: false, first_name: "Boris" };
const helper = { id: 10004, is_bot: true, first_name: "Helper", username: "helper_bot" };

const team = { id: -1001, type: "supergroup", title: "Team" };
const other = { id: -1002, type: "supergroup", title: "Other", username: "other_group" };
const news = { id: -1003, type: "channel", title: "News" };

const privately = (person: Json) => ({ ...person, type: "private" });
const person = ({ id }: { id: number }): Subject => ({ kind: "person", id: String(id) });
const group = ({ id }: { id: number }): Subject => ({ kind: "chat", id: String(id) });

/** What the Bot API refuses, by method and chat. */
class Refusal {
  public readonly code: number;
  public readonly description: string;
  public readonly parameters: Json | undefined;

  public constructor(code: number, description: string, parameters?: Json) {
    this.code = code;
    this.description = description;
    this.parameters = parameters;
  }
}

/** A Bot API that gives the bot the updates it is told to, and keeps what the bot asked of it. */
class BotApi {
  public readonly calls: Call[] = [];
  /** What a method answers, where the plain answer will not do. */
  public readonly answers = new Map<string, (payload: Json) => unknown>();
  public readonly files = new Map<string, Uint8Array>();
  #updates: Json[] = [];
  #nextId = 1;
  #pushed = (): void => undefined;
  readonly #server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 1_000_000,
    fetch: async (request) => await this.answer(request),
  });

  public get url(): string {
    return `http://127.0.0.1:${this.#server.port}`;
  }

  public async stop(): Promise<void> {
    this.#pushed();
    await this.#server.stop(true);
  }

  public said(method: string): readonly Json[] {
    return this.calls.filter((call) => call.method === method).map(({ payload }) => payload);
  }

  /** Give the bot updates; resolves once it has asked for what comes after them, and had a moment for them. */
  public async push(...updates: readonly Json[]): Promise<void> {
    this.#updates.push(...updates.map((update) => ({ ...update, update_id: this.#nextId++ })));
    this.#pushed();
    while (this.#updates.length > 0) await sleep(5);
    await sleep(40);
  }

  private async answer(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const file = this.files.get(pathname);
    if (file !== undefined) return new Response(file);
    const method = pathname.replace(`/bot${token}/`, "");
    const payload = (await request.json().catch(() => ({}))) as Json;
    if (method === "getUpdates") return ok(await this.updates(payload));
    this.calls.push({ method, payload });
    const result = this.answers.get(method)?.(payload) ?? plainAnswer(method);
    if (!(result instanceof Refusal)) return ok(result);
    const { code: error_code, ...why } = result;
    return Response.json({ ok: false, error_code, ...why }, { status: error_code });
  }

  private async updates({ offset = 0 }: { offset?: number }): Promise<readonly Json[]> {
    this.#updates = this.#updates.filter(({ update_id }) => (update_id as number) >= offset);
    if (this.#updates.length === 0) {
      const pushed = new Promise<void>((resolve) => {
        this.#pushed = resolve;
      });
      await Promise.race([pushed, sleep(1_000, undefined, { ref: false })]);
    }
    return this.#updates;
  }
}

function ok(result: unknown): Response {
  return Response.json({ ok: true, result });
}

function plainAnswer(method: string): unknown {
  switch (method) {
    case "getMe":
      return { ...bot, supports_guest_queries: true };
    case "getMyCommands":
      return [];
    case "sendMessage":
    case "sendRichMessage":
      return { message_id: 900, date: 1, chat: privately(olga) };
    default:
      return true;
  }
}

const logger = new Logger("error");
let folder: string;
let api: BotApi;
let storage: Database;
let access: Access;
let channel: TelegramChannel;
let received: InboundMessage[];
let messageId = 100;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "wirebot-telegram-"));
  api = new BotApi();
  storage = openStorage(folder, logger);
  received = [];
});

afterEach(async () => {
  await channel?.stop();
  await api.stop();
  storage.close();
  await rm(folder, { recursive: true, force: true });
});

const inbox: Inbox = {
  arriving: () => ({ signal: new AbortController().signal, done: () => undefined }),
  received: async (message) => {
    received.push(message);
  },
  suggest: async () => [],
};

/** A connector whose owner is Olga, with these rules in the configuration. */
function connector(...letIn: readonly Subject[]): TelegramChannel {
  const configured = new Map([["telegram", { owner: String(olga.id), letIn }]]);
  access = new Access(storage, new WirebotSettingsStore(storage), configured);
  channel = new TelegramChannel(
    token,
    api.url,
    access.for("telegram"),
    1,
    join(folder, "attachments"),
    new Journal(join(folder, "events.jsonl"), logger),
    logger,
  );
  return channel;
}

async function started(...letIn: readonly Subject[]): Promise<TelegramChannel> {
  await connector(...letIn).start(inbox, new AbortController().signal);
  return channel;
}

/** A message, tagging the bot where it takes that to call it. */
function message(from: Json, chat: Json, more: Json = {}): { message: Json } {
  messageId += 1;
  const text = chat.type === "private" ? "Hi" : "@wire_bot hi";
  return { message: { message_id: messageId, date: 1, from, chat, text, ...more } };
}

function press(from: Json, chat: Json, data: string): Json {
  const pressed = { message_id: 5, date: 1, from: bot, chat, text: "Done" };
  return { callback_query: { id: "77", from, chat_instance: "1", data, message: pressed } };
}

const senders = (): readonly string[] => received.map(({ sender }) => sender.displayName);
const newcomers = (words = "") =>
  access
    .newcomers("telegram", words)
    .toSorted((left, right) => left.name.localeCompare(right.name));

describe("A person is brought to the core", () => {
  test("when they are the owner or a rule of their own lets them in, wherever they write", async () => {
    await started(person(anna));
    await api.push(
      message(olga, privately(olga)),
      message(olga, other),
      message(anna, privately(anna)),
      message(anna, other),
      message(boris, privately(boris)),
      message(boris, other),
    );
    expect(senders()).toEqual(["Olga", "Olga", "Anna K", "Anna K"]);
  });

  test("when a group's rule lets everyone in there, and only there", async () => {
    await started(group(team));
    const guest = (chat: Json) => ({
      guest_message: { ...message(boris, chat).message, guest_query_id: "g" },
    });
    await api.push(
      message(boris, team),
      message(boris, team, { text: "Just talking" }),
      message(boris, other),
      message(boris, privately(boris)),
      guest(other),
    );
    expect(received.map(({ address }) => address.key)).toEqual([`telegram:${team.id}:0`]);
  });

  test("and nobody who is not a person, whatever the group's rule", async () => {
    await started(group(team), person(helper));
    const service = { id: 777000, is_bot: false, first_name: "Telegram" };
    const inChannelsName = { id: 136817688, is_bot: true, first_name: "Channel" };
    await api.push(
      message(helper, team),
      message(helper, privately(helper)),
      message(inChannelsName, team, { sender_chat: news }),
      message(boris, team, { sender_chat: team }),
      message(service, team, { sender_chat: news, is_automatic_forward: true }),
      message(service, team, { is_automatic_forward: true }),
    );
    expect(received).toEqual([]);
    expect(newcomers().map(({ name }) => name)).toEqual([]);
  });

  test("not in a channel's direct messages by a group's rule: anyone may write there", async () => {
    const inbox = { ...team, is_direct_messages: true };
    await started(group(inbox), person(anna));
    const topic = { direct_messages_topic: { topic_id: 4 } };
    await api.push(message(boris, inbox, topic), message(anna, inbox, topic));
    expect(senders()).toEqual(["Anna K"]);
    expect(newcomers("Team")).toEqual([]);
  });

  test("by a guest's call, when a rule of their own lets them in", async () => {
    await started(person(anna));
    await api.push(
      { guest_message: { ...message(anna, other).message, guest_query_id: "g1" } },
      { guest_message: { ...message(boris, other).message, guest_query_id: "g2" } },
      // In a chat of two other people, where the bot can say nothing by itself.
      { guest_message: { ...message(boris, privately(anna)).message, guest_query_id: "g3" } },
    );
    expect(received.map(({ address }) => address.key)).toEqual(["telegram:guest:g1"]);
    expect(newcomers().map(({ name }) => name)).toEqual(["Boris"]);
    expect(api.said("sendMessage")).toEqual([]);
  });

  test("no more once the rule is taken back", async () => {
    await started();
    access.letIn("telegram", [{ ...person(anna), name: "Anna" }]);
    await api.push(message(anna, privately(anna)));
    access.shutOut("telegram", person(anna));
    await api.push(message(anna, privately(anna)));
    expect(senders()).toEqual(["Anna K"]);
  });

  test("with their files, in a new folder, by the address an agent knows", async () => {
    await started();
    const bytes = new TextEncoder().encode("the report");
    api.answers.set("getFile", () => ({ file_id: "F", file_path: "documents/a b.txt" }));
    api.files.set(`/file/bot${token}/documents/a%20b.txt`, bytes);
    const document = { file_id: "F", file_unique_id: "U", file_name: "report.txt" };
    await api.push(message(olga, privately(olga), { text: undefined, document }));
    const path = received[0]?.attachments[0]?.path ?? "";
    expect(dirname(dirname(path))).toBe(join(folder, "attachments"));
    expect(path).toEndWith("01-report.txt");
    expect(await readFile(path, "utf8")).toBe("the report");
  });
});

describe("A button", () => {
  test("is pressed by whoever may write there; anyone else is told alone", async () => {
    await started(group(team));
    await api.push(press(boris, team, "tx:stop:"), press(anna, other, "tx:stop:"));
    expect(received.map(({ command, sender }) => [command?.name, sender.displayName])).toEqual([
      ["stop", "Boris"],
    ]);
    expect(api.said("answerCallbackQuery")[1]).toMatchObject({
      text: notLetInText,
      show_alert: true,
    });
    expect(api.said("sendMessage")).toEqual([]);
    expect(newcomers("@anna")).toHaveLength(1);
  });

  test("of a question is no answer once its person is not let in any more", async () => {
    await started();
    access.letIn("telegram", [{ ...person(anna), name: "Anna" }]);
    await api.push(message(anna, privately(anna)));
    const options = [{ id: "yes", label: "Yes" }];
    const asked = received[0]?.responder.ask({ prompt: "Shall I?", options });
    while (api.said("sendRichMessage").length === 0) await sleep(5);
    const { reply_markup } = api.said("sendRichMessage")[0] as {
      reply_markup: { inline_keyboard: { callback_data: string }[][] };
    };
    const data = reply_markup.inline_keyboard[0]?.[0]?.callback_data ?? "";
    access.shutOut("telegram", person(anna));
    await api.push(press(anna, privately(anna), data));
    expect(await Promise.race([asked, sleep(50, "open")])).toBe("open");
    access.letIn("telegram", [{ ...person(anna), name: "Anna" }]);
    await api.push(press(anna, privately(anna), data));
    expect(await asked).toEqual(["yes"]);
  });

  test("runs stop and continue alone, whoever sent it", async () => {
    await started();
    await api.push(
      press(olga, privately(olga), "tx:restart:"),
      press(olga, privately(olga), "tx:logout:claude"),
      press(olga, privately(olga), "tx:continue:run-1"),
    );
    expect(received.map(({ command }) => command)).toEqual([{ name: "continue", args: "run-1" }]);
    expect(decodeCommandAction(encodeCommandAction("stop", ""))).toEqual({
      name: "stop",
      args: "",
    });
    expect(decodeCommandAction("tx:config:")).toBeUndefined();
    expect(() => encodeCommandAction("config", "")).toThrow();
  });
});

describe("Who is not let in", () => {
  test("is told so once in their own chat, and the owner finds them", async () => {
    await started();
    await api.push(
      message(anna, privately(anna), { text: "/start" }),
      message(anna, privately(anna)),
      message(boris, privately(boris)),
    );
    expect(api.said("sendMessage")).toEqual([
      { chat_id: anna.id, text: notLetInText },
      { chat_id: boris.id, text: notLetInText },
    ]);
    expect(newcomers("ann")).toEqual([{ ...person(anna), name: "Anna K", detail: "@anna" }]);
    expect(newcomers("boris")).toEqual([{ ...person(boris), name: "Boris" }]);
  });

  test("is noted in a group when they call the bot, which says nothing there", async () => {
    await started();
    const reply = { message_id: 1, date: 1, from: bot, chat: team, text: "Done" };
    await api.push(
      message(anna, team, { text: "lunch?" }),
      message(anna, team, { text: "/status@helper_bot" }),
    );
    expect(newcomers("Anna")).toEqual([]);
    await api.push(
      message(anna, team, { text: "thanks", reply_to_message: reply }),
      message(boris, team, { text: "/status" }),
    );
    expect(newcomers().map(({ name }) => name)).toEqual(["Anna K", "Boris", "Team"]);
    expect(received).toEqual([]);
    expect(api.said("sendMessage")).toEqual([]);
  });
});

describe("A group", () => {
  const membership = (chat: Json, status: string, more: Json = {}) => ({
    my_chat_member: {
      chat,
      from: boris,
      date: 1,
      old_chat_member: { status: "left", user: bot },
      new_chat_member: { status, user: bot, ...more },
    },
  });

  test("is offered to the owner while the bot is in it", async () => {
    await started();
    await api.push(
      membership(team, "member"),
      membership(news, "administrator"),
      message(boris, other, { text: "morning" }),
    );
    expect(newcomers()).toEqual([
      { ...group(other), name: "Other", detail: "@other_group" },
      { ...group(team), name: "Team" },
    ]);
    await api.push(
      membership(team, "left"),
      message(boris, team, { text: undefined, left_chat_member: bot }),
      membership(other, "restricted", { is_member: false }),
    );
    expect(newcomers()).toEqual([]);
  });

  test("keeps its rule when Telegram gives it another id", async () => {
    await started();
    const old = { id: -42, type: "group", title: "Team" };
    access.letIn("telegram", [{ ...group(old), name: "Team" }]);
    await api.push(
      message(boris, old),
      message(boris, old, { text: undefined, migrate_to_chat_id: team.id }),
      message(boris, team, { text: undefined, migrate_from_chat_id: old.id }),
      message(boris, team),
    );
    expect(access.rules("telegram")).toEqual([{ ...group(team), name: "Team" }]);
    expect(received.map(({ address }) => address.key)).toEqual([
      `telegram:${old.id}:0`,
      `telegram:${team.id}:0`,
    ]);
    expect(newcomers("Team")).toEqual([]);
  });
});

describe("Work that goes on by itself", () => {
  const user = ({ id }: { id: number }, provider = "telegram"): ProviderReference => ({
    provider,
    resource: "user",
    id: String(id),
  });
  const chat = (chatId: number): TelegramPlace => ({ chatId, destination: { kind: "chat" } });
  const may = async (who: { id: number }, place: TelegramPlace, provider?: string) =>
    await channel.admits(user(who, provider), telegramDeliveryTarget(place));
  const inTeam = (status: string, more: Json = {}) =>
    api.answers.set("getChatMember", () => ({ status, user: boris, ...more }));

  test("goes on for whoever is let in to its chat", async () => {
    connector(person(anna), group(team));
    inTeam("member");
    const topic = { kind: "topic", messageThreadId: 7 } as const;
    const direct = { kind: "directMessagesTopic", directMessagesTopicId: 7 } as const;
    expect(await may(olga, chat(team.id))).toBe(true);
    expect(await may(anna, chat(other.id))).toBe(true);
    expect(await may(boris, { chatId: team.id, destination: direct })).toBe(false);
    expect(await may(boris, chat(other.id))).toBe(false);
    expect(await may(boris, chat(boris.id))).toBe(false);
    expect(await may(olga, chat(olga.id), "slack")).toBe(false);
    expect(api.calls).toEqual([]);
    expect(await may(boris, chat(team.id))).toBe(true);
    expect(await may(boris, { chatId: team.id, destination: topic })).toBe(true);
    expect(api.said("getChatMember")).toEqual(
      [1, 2].map(() => ({ chat_id: team.id, user_id: boris.id })),
    );
  });

  test("goes on by a group's rule only for who is still in the group", async () => {
    connector(group(team));
    for (const status of ["creator", "administrator", "member"]) {
      inTeam(status);
      expect(await may(boris, chat(team.id))).toBe(true);
    }
    for (const status of ["left", "kicked"]) {
      inTeam(status);
      expect(await may(boris, chat(team.id))).toBe(false);
      const beside = telegramDeliveryTarget(chat(team.id));
      expect(await channel.openChat(beside, user(boris), "A task")).toBeUndefined();
    }
    for (const isIn of [true, false]) {
      inTeam("restricted", { is_member: isIn });
      expect(await may(boris, chat(team.id))).toBe(isIn);
    }
  });

  test("goes by the rule alone where Telegram hides the members, and by any other answer it gives", async () => {
    connector(group(team));
    for (const [code, description, isLetIn] of [
      [400, "Bad Request: CHAT_ADMIN_REQUIRED", true],
      [400, "Bad Request: member list is inaccessible", true],
      [400, "Bad Request: member not found", false],
      [400, "Bad Request: PARTICIPANT_ID_INVALID", false],
      [400, "Bad Request: chat not found", false],
      [403, "Forbidden: bot was kicked from the supergroup chat", false],
    ] as const) {
      api.answers.set("getChatMember", () => new Refusal(code, description));
      expect(await may(boris, chat(team.id))).toBe(isLetIn);
    }
  });

  test("waits while Telegram gives no answer", async () => {
    connector(group(team));
    for (const refusal of [
      new Refusal(500, "Internal Server Error"),
      new Refusal(429, "Too Many Requests: retry after 60", { retry_after: 60 }),
      new Refusal(401, "Unauthorized"),
    ]) {
      api.answers.set("getChatMember", () => refusal);
      await expect(may(boris, chat(team.id))).rejects.toThrow(refusal.description);
    }
    await api.stop();
    await expect(may(boris, chat(team.id))).rejects.toThrow();
  });

  test("does not go on by a rule that was taken back while Telegram was asked", async () => {
    connector();
    access.letIn("telegram", [{ ...group(team), name: "Team" }]);
    api.answers.set("getChatMember", () => {
      access.shutOut("telegram", group(team));
      return { status: "member", user: boris };
    });
    expect(await may(boris, chat(team.id))).toBe(false);
  });
});

describe("The directory", () => {
  const picture = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

  beforeEach(() => {
    const photo = { small_file_id: "small", big_file_id: "big" };
    api.answers.set("getChat", ({ chat_id }) => {
      switch (String(chat_id)) {
        case String(anna.id):
          return { ...privately(anna), photo };
        case String(boris.id):
          return privately(boris);
        case String(team.id):
          return { ...team, photo };
        case "@other_group":
          return other;
        case "@news":
          return news;
        default:
          return new Refusal(400, "Bad Request: chat not found");
      }
    });
    api.answers.set("getChatMemberCount", () => 12);
    api.answers.set("getFile", ({ file_id }) => ({ file_path: `photos/${file_id}.jpg` }));
    api.answers.set("getUserProfilePhotos", () => ({
      total_count: 1,
      photos: [[{ file_id: "own" }, { file_id: "own-large" }]],
    }));
    for (const file of ["small", "own"]) {
      api.files.set(`/file/bot${token}/photos/${file}.jpg`, picture);
    }
  });

  const dataUri = `data:image/jpeg;base64,${Buffer.from(picture).toString("base64")}`;

  test("finds by an id typed whole, or a public group's name", async () => {
    const { directory } = connector();
    expect(await directory.search(String(anna.id))).toEqual([
      { ...person(anna), name: "Anna K", detail: "@anna", picture: dataUri },
    ]);
    expect(await directory.search("@other_group")).toEqual([
      { ...group(other), name: "Other", detail: "@other_group" },
    ]);
    expect(await directory.search("98765")).toEqual([
      { kind: "person", id: "98765", name: "98765", detail: "Has not written to the bot yet" },
    ]);
    for (const words of ["", "anna", "12", "-100555", "@news", "@nobody"]) {
      expect(await directory.search(words)).toEqual([]);
    }
  });

  test("shows people and groups as they are, and asks Telegram once", async () => {
    const { directory } = connector();
    expect(await directory.lookUp(person(boris))).toEqual({
      ...person(boris),
      name: "Boris",
      picture: dataUri,
    });
    const shown = { ...group(team), name: "Team", detail: "12 members", picture: dataUri };
    expect(await directory.lookUp(group(team))).toEqual(shown);
    expect(await directory.lookUp(group(team))).toEqual(shown);
    expect(api.said("getChat")).toHaveLength(2);
    expect(await directory.lookUp({ kind: "chat", id: String(anna.id) })).toBeUndefined();
    expect(await directory.lookUp({ kind: "person", id: "98765" })).toBeUndefined();
  });

  test("goes without a picture that is too large or does not come", async () => {
    const { directory } = connector();
    api.files.set(`/file/bot${token}/photos/small.jpg`, new Uint8Array(200_000));
    expect(await directory.lookUp(person(anna))).toEqual({
      ...person(anna),
      name: "Anna K",
      detail: "@anna",
    });
    api.answers.set("getFile", () => new Refusal(400, "Bad Request: file is gone"));
    expect(await directory.lookUp(person(boris))).toEqual({ ...person(boris), name: "Boris" });
  });
});

describe("What the owner picks in Telegram's own list", () => {
  beforeEach(() => api.answers.set("savePreparedKeyboardButton", () => ({ id: "prepared" })));

  /** Ask for it as the web app does; resolves with the id Telegram gives the answer. */
  async function ask(kind: "person" | "chat"): Promise<number> {
    expect(await channel.directory.ask(kind)).toBe("prepared");
    const { user_id, button } = api.said("savePreparedKeyboardButton").at(-1) as {
      user_id: number;
      button: Record<string, { request_id: number }>;
    };
    expect(user_id).toBe(olga.id);
    return (kind === "person" ? button.request_users : button.request_chat)?.request_id ?? 0;
  }
  const people = (from: Json, requestId: number, ...users: readonly { id: number }[]) =>
    message(from, privately(from), {
      text: undefined,
      users_shared: {
        request_id: requestId,
        users: users.map(({ id, ...names }) => ({ ...names, user_id: id })),
      },
    });
  const chat = (requestId: number, chatId: number, title?: string) =>
    message(olga, privately(olga), {
      text: undefined,
      chat_shared: { request_id: requestId, chat_id: chatId, title },
    });

  test("is let in, and no message of it goes to an agent", async () => {
    await started();
    const requestId = await ask("person");
    await api.push(people(olga, requestId, anna, { id: boris.id }));
    await api.push(chat(await ask("chat"), team.id, "Team"));
    expect(access.rules("telegram")).toEqual([
      { ...person(anna), name: "Anna K" },
      { ...person(boris), name: String(boris.id) },
      { ...group(team), name: "Team" },
    ]);
    expect(api.said("sendMessage")).toEqual([
      { chat_id: olga.id, text: `Let in: Anna K, ${boris.id}.` },
      { chat_id: olga.id, text: "Let in: everyone in Team." },
    ]);
    expect(received).toEqual([]);
    await channel.stop();
    const events = (await readFile(join(folder, "events.jsonl"), "utf8")).trim().split("\n");
    expect(events.map((line) => JSON.parse(line).to_wirebot)).toEqual([true, true]);
  });

  test("counts once, from the owner, and as what was asked for", async () => {
    await started(person(anna));
    const requestId = await ask("person");
    await api.push(
      people(anna, requestId, boris),
      people(olga, requestId + 1, boris),
      chat(requestId, team.id, "Team"),
    );
    expect(access.rules("telegram")).toEqual([]);
    await api.push(people(olga, requestId, boris));
    await api.push(people(olga, requestId, helper));
    expect(access.rules("telegram")).toEqual([{ ...person(boris), name: "Boris" }]);
  });

  test("may be picked again when it could not be kept", async () => {
    await started();
    const requestId = await ask("person");
    const keeping = spyOn(access, "letIn").mockImplementationOnce(() => {
      throw new Error("The disk is full.");
    });
    const quiet = spyOn(console, "error").mockImplementation(() => undefined);
    await api.push(people(olga, requestId, boris));
    quiet.mockRestore();
    expect(keeping).toHaveBeenCalledTimes(1);
    expect(access.rules("telegram")).toEqual([]);
    await api.push(people(olga, requestId, boris));
    expect(access.rules("telegram")).toEqual([{ ...person(boris), name: "Boris" }]);
  });

  test("goes to the agent when Wirebot did not ask for it: a button of the agent's own did", async () => {
    await started(person(anna));
    const requestId = (await ask("person")) + 1;
    await api.push(
      people(olga, requestId, boris),
      chat(requestId, team.id, "Team"),
      people(anna, requestId, boris),
      people(boris, requestId, anna),
    );
    expect(access.rules("telegram")).toEqual([]);
    expect(senders()).toEqual(["Olga", "Olga", "Anna K"]);
    const [users, group] = received.map(({ text }) => text);
    expect(users).toContain(String(boris.id));
    expect(group).toContain(String(team.id));
    expect(api.said("sendMessage")).toEqual([{ chat_id: boris.id, text: notLetInText }]);
  });
});

describe("The menu", () => {
  const key = miniAppKey(token, String(olga.id));
  const settings = (url: string) => ({
    type: "web_app",
    text: "Settings",
    web_app: { url: `${url}/miniapp?key=${key}` },
  });

  test("has the settings in the owner's chat alone", async () => {
    await started(person(anna), group(team));
    await channel.webAppAt("https://wirebot.example");
    expect(api.said("setChatMenuButton")).toEqual([
      { menu_button: { type: "commands" } },
      { chat_id: anna.id, menu_button: { type: "default" } },
      { chat_id: olga.id, menu_button: settings("https://wirebot.example") },
    ]);
    await channel.webAppAt(undefined);
    expect(api.said("setChatMenuButton").at(-1)).toEqual({
      chat_id: olga.id,
      menu_button: { type: "default" },
    });
  });

  test("lists the owner's commands to the owner alone", async () => {
    await started();
    const lists = api.said("setMyCommands") as {
      scope: { type: string; chat_id?: number };
      commands: { command: string }[];
    }[];
    const settingsIn = lists.map(({ scope, commands }) => [
      scope.type,
      scope.chat_id,
      commands.some(({ command }) => command === "config"),
      commands.some(({ command }) => command === "new"),
    ]);
    expect(settingsIn).toEqual([
      ["default", undefined, false, true],
      ["all_group_chats", undefined, false, true],
      ["all_private_chats", undefined, false, true],
      ["chat", olga.id, true, true],
    ]);
  });

  test("takes the owner's commands back from whoever was the owner before", async () => {
    const lists = new Map<unknown, unknown>();
    const scopeOf = ({ scope }: Json): unknown => (scope as { chat_id?: number }).chat_id;
    api.answers.set("getMyCommands", (payload) => lists.get(scopeOf(payload)) ?? []);
    api.answers.set("setMyCommands", (payload) => {
      lists.set(scopeOf(payload), payload.commands);
      return true;
    });
    api.answers.set("deleteMyCommands", (payload) => lists.delete(scopeOf(payload)));
    lists.set(anna.id, [{ command: "config", description: "Settings" }]);
    await started(person(anna));
    await channel.webAppAt("https://wirebot.example");
    expect([...lists.keys()]).toEqual([undefined, olga.id]);
  });

  test("comes to the owner's chat once they first write", async () => {
    let isBegun = false;
    const unlessBegun = ({ chat_id, scope }: { chat_id?: number; scope?: Json }): unknown =>
      !isBegun && (chat_id ?? scope?.chat_id) === olga.id
        ? new Refusal(400, "Bad Request: chat not found")
        : true;
    api.answers.set("setMyCommands", unlessBegun);
    api.answers.set("setChatMenuButton", unlessBegun);
    const quiet = console.error;
    console.error = () => undefined;
    try {
      await started();
      await channel.webAppAt("https://one.example");
      await channel.webAppAt("https://two.example");
    } finally {
      console.error = quiet;
    }
    isBegun = true;
    api.calls.length = 0;
    await api.push(message(boris, privately(boris)));
    expect(api.said("setChatMenuButton")).toEqual([]);
    await api.push(message(olga, privately(olga)), message(olga, privately(olga)));
    expect(api.said("setChatMenuButton")).toContainEqual({
      chat_id: olga.id,
      menu_button: settings("https://two.example"),
    });
    expect(api.said("setMyCommands")[0]).toMatchObject({
      scope: { type: "chat", chat_id: olga.id },
    });
    api.calls.length = 0;
    await api.push(message(olga, privately(olga)));
    expect(api.said("setChatMenuButton")).toEqual([]);
  });
});

describe("The Bot API as agents reach it", () => {
  test("keeps the menu button, whose address has the owner's key, from them", async () => {
    connector();
    const { environment, answer } = telegramApi(token, api.url, 1);
    const call = async (path: string, init?: RequestInit): Promise<Response> =>
      await answer(
        new Request(`http://127.0.0.1:1/bot${environment.WIREBOT_TELEGRAM_TOKEN}/${path}`, init),
      );
    for (const path of [
      "getChatMenuButton",
      "setChatMenuButton?chat_id=1",
      "SETCHATMENUBUTTON",
      "getchatmenubutton/",
      "%67etChatMenu%42utton",
      "/getChatMenuButton",
      "%2FgetChatMenuButton",
      "x/%2e%2e/getChatMenuButton",
      "%zz/getChatMenuButton",
    ]) {
      for (const method of ["GET", "POST"]) {
        const refused = await call(path, { method });
        expect(refused.status).toBe(403);
        expect(await refused.json()).toMatchObject({ ok: false, error_code: 403 });
      }
    }
    expect(api.calls).toEqual([]);
    expect(await (await call("getMe")).json()).toMatchObject({ ok: true });
    expect(api.said("getMe")).toHaveLength(1);
  });
});
