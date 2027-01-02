import { Database as SqliteDatabase } from "bun:sqlite";
import { afterEach, describe, expect, mock, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Channel, Interaction } from "discord.js";
import type { CallbackQuery, Message } from "grammy/types";
import type { DiscordPostOptions } from "../src/channels/discord/api.js";
import { isLetIn as isLetInToDiscord } from "../src/channels/discord/chat.js";
import { DiscordInteractions, type InteractionHost } from "../src/channels/discord/interactions.js";
import { DiscordResponder } from "../src/channels/discord/reply.js";
import { SlackAuthorization, type SlackStanding } from "../src/channels/slack/authorization.js";
import { TelegramDirectory } from "../src/channels/telegram/directory.js";
import type { FileSource } from "../src/channels/telegram/inbound-files.js";
import { TelegramReceiver } from "../src/channels/telegram/receiver.js";
import type { TelegramAnswering } from "../src/channels/telegram/responder.js";
import { loadAppConfig } from "../src/config/env.js";
import { Access, type ConfiguredAccess, type Known, type Subject } from "../src/core/access.js";
import type { InboundMessage, MessagingChannel } from "../src/core/channel.js";
import { notLetInText } from "../src/core/commands.js";
import { WirebotSettingsStore } from "../src/core/settings-store.js";
import { AccessController } from "../src/miniapp/access.js";
import { Logger } from "../src/shared/logger.js";
import { openStorage } from "../src/storage/schema.js";

const logger = new Logger("error");
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function newFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), "wirebot-access-test-"));
  folders.push(folder);
  return folder;
}

function accessTo(messenger: string, configured: Partial<ConfiguredAccess> = {}): Access {
  const storage = openStorage(newFolder(), logger);
  const access = { owner: "1", letIn: [], ...configured };
  return new Access(storage, new WirebotSettingsStore(storage), new Map([[messenger, access]]));
}

const person = (id: string): Known => ({ kind: "person", id, name: `Person ${id}` });

describe("the configuration", () => {
  const token = "123456:replace-me-please";
  const telegram = (environment: Record<string, string>) =>
    loadAppConfig({ TELEGRAM_BOT_TOKEN: token, ...environment }).telegram?.access;
  const slack = (environment: Record<string, string>) =>
    loadAppConfig({ SLACK_BOT_TOKEN: "xoxb-1", SLACK_APP_TOKEN: "xapp-1", ...environment }).slack
      ?.access;

  test("names one owner", () => {
    expect(telegram({ TELEGRAM_OWNER_ID: "42" })).toEqual({ owner: "42", letIn: [] });
    expect(() => telegram({})).toThrow("TELEGRAM_OWNER_ID");
    expect(() => telegram({ TELEGRAM_OWNER_ID: "42,43" })).toThrow();
  });

  test("of before 0.7 makes the first of its admins the owner, and keeps the others let in", () => {
    const others = [{ kind: "person", id: "43" }] as const;
    expect(telegram({ TELEGRAM_ALLOWED_USER_IDS: "42, 43" })).toEqual({
      owner: "42",
      letIn: others,
    });
    expect(telegram({ TELEGRAM_ALLOWED_USER_IDS: "43", TELEGRAM_OWNER_ID: "42" })).toEqual({
      owner: "42",
      letIn: others,
    });
    expect(slack({ SLACK_ALLOWED_USER_IDS: "U0A,U0B", SLACK_ADMIN_USER_IDS: "U0B" })).toEqual({
      owner: "U0B",
      letIn: [{ kind: "person", id: "U0A" }],
    });
    // Nobody is taken for the owner of a whole workspace.
    const everyone = [{ kind: "workspace", id: "*" }] as const;
    expect(slack({ SLACK_ALLOWED_USER_IDS: "*" })).toEqual({ owner: undefined, letIn: everyone });
    expect(() => telegram({ TELEGRAM_ALLOWED_USER_IDS: "*" })).toThrow();
  });
});

test("rules count in their own messenger, until the owner takes them back", () => {
  const access = accessTo("slack", { letIn: [{ kind: "person", id: "fixed" }] });
  access.letIn("slack", person("2"));
  access.letIn("slack", person("2"));
  expect(access.rules("slack")).toHaveLength(1);
  expect(access.for("slack").has("person", "2")).toBe(true);
  expect(access.for("slack").has("channel", "2")).toBe(false);
  expect(access.for("telegram").has("person", "2")).toBe(false);
  // Whoever is let in is no owner.
  expect(access.isOwner({ provider: "slack", resource: "user", id: "2" })).toBe(false);
  expect(access.isOwner({ provider: "telegram", resource: "user", id: "1" })).toBe(false);
  for (const id of ["2", "fixed"]) access.shutOut("slack", { kind: "person", id });
  expect(access.for("slack").has("person", "2")).toBe(false);
  expect(access.for("slack").has("person", "fixed")).toBe(true);
});

test("Telegram takes the owner, those let in, and everyone in a group that is let in", async () => {
  const access = accessTo("telegram");
  access.letIn("telegram", person("2"));
  access.letIn("telegram", { kind: "chat", id: "-100", name: "Team" });
  const received: InboundMessage[] = [];
  const press = mock(async () => {});
  const sendMessage = mock(async (_chat: number, _text: string) => undefined);
  const receiver = new TelegramReceiver({
    inbox: {
      arriving: () => ({ signal: new AbortController().signal, done: () => undefined }),
      received: async (message) => void received.push(message),
      suggest: async () => [],
    },
    botUsername: "wire_bot",
    admission: access.for("telegram"),
    files: { api: {} as never, apiRoot: "", botToken: "", directory: "" },
    answering: {
      api: { sendMessage },
      questions: { expects: () => false, press },
    } as unknown as TelegramAnswering,
    logger,
  });
  const write = async (from: number, chat: number, isBot = false): Promise<boolean | undefined> => {
    received.length = 0;
    const inGroup = { id: chat, type: "supergroup", title: "Team" };
    await receiver.receive({
      message_id: 1,
      date: 0,
      from: { id: from, is_bot: isBot, first_name: "Somebody" },
      chat: chat < 0 ? inGroup : { id: chat, type: "private", first_name: "Somebody" },
      text: "/status@wire_bot",
      entities: [{ type: "bot_command", offset: 0, length: 16 }],
    } as Message);
    return received[0]?.isOwner;
  };
  expect(await write(1, 1)).toBe(true);
  expect(await write(2, 2)).toBe(false);
  expect(await write(2, -200)).toBe(false);
  expect(await write(3, -100)).toBe(false);
  expect(sendMessage).not.toHaveBeenCalled();
  // Not by a group in another, nor in private; and never a bot.
  for (const chat of [-200, 3, 3]) expect(await write(3, chat)).toBeUndefined();
  expect(await write(4, -100, true)).toBeUndefined();
  expect(sendMessage.mock.calls).toEqual([[3, notLetInText]]);
  expect(access.met("telegram")).toMatchObject([{ kind: "person", id: "3", name: "Somebody" }]);
  const button = { data: "q:0123456789abcdef:0", from: { id: 2 } } as CallbackQuery;
  await receiver.press(button);
  access.shutOut("telegram", person("2"));
  await receiver.press(button);
  expect(press).toHaveBeenCalledTimes(1);
});

test("Telegram's own window lets in whom the owner chooses, once, and no one an agent asked for", async () => {
  const access = accessTo("telegram");
  const savePreparedKeyboardButton = mock(async (_user: number, _button: object) => ({ id: "w" }));
  const source = { api: { savePreparedKeyboardButton } } as unknown as FileSource;
  const directory = new TelegramDirectory(source, access.for("telegram"));
  const ask = async (kind: "person" | "chat"): Promise<number> => {
    expect(await directory.askOwner(kind)).toBe("w");
    const [user, button] = savePreparedKeyboardButton.mock.lastCall ?? [];
    expect(user).toBe(1);
    return Number(/"request_id":(\d+)/u.exec(JSON.stringify(button))?.[1]);
  };
  const answer = (from: number, shared: object): boolean =>
    directory.take({ from: { id: from }, chat: { id: from }, ...shared } as Message);
  const people = (request_id: number) => ({
    users_shared: {
      request_id,
      users: [{ user_id: 1 }, { user_id: 2, first_name: "Anna", last_name: "K" }, { user_id: 3 }],
    },
  });
  const requestId = await ask("person");
  const group = { request_id: await ask("chat"), chat_id: -100, title: "Team" };
  expect(answer(1, people(requestId + 1))).toBe(false);
  expect(answer(2, people(requestId))).toBe(false);
  expect(answer(1, { text: "hello" })).toBe(false);
  expect(access.rules("telegram")).toEqual([]);
  expect(answer(1, people(requestId))).toBe(true);
  expect(answer(1, people(requestId))).toBe(false);
  expect(answer(1, { chat_shared: group })).toBe(true);
  expect(access.rules("telegram")).toEqual([
    { kind: "person", id: "2", name: "Anna K" },
    { kind: "person", id: "3", name: "3" },
    { kind: "chat", id: "-100", name: "Team" },
  ]);
});

test("Slack asks what someone is to the workspace before a place lets them in", async () => {
  const people: Record<string, SlackStanding> = {
    MEMBER: { team_id: "T1" },
    GUEST: { team_id: "T1", is_restricted: true },
    OUTSIDER: { team_id: "T2" },
    BOT: { team_id: "T1", is_bot: true },
    LEFT: { team_id: "T1", deleted: true },
  };
  const directory = {
    signedIn: () => ({ id: "T1", name: "Team" }),
    askAbout: async (id: string) => people[id],
  };
  const letIn = async (rule: Subject, channel: string): Promise<readonly string[]> => {
    const access = accessTo("slack");
    access.letIn("slack", { ...rule, name: "Rule" });
    const authorization = new SlackAuthorization(access.for("slack"), directory, logger);
    const ids = ["1", ...Object.keys(people)];
    const answers = await Promise.all(ids.map((id) => authorization.letsIn(id, channel)));
    return ids.filter((_, index) => answers[index]);
  };
  expect(await letIn({ kind: "workspace", id: "T1" }, "D1")).toEqual(["1", "MEMBER"]);
  expect(await letIn({ kind: "workspace", id: "*" }, "C1")).toEqual(["1", "MEMBER"]);
  expect(await letIn({ kind: "workspace", id: "T2" }, "C1")).toEqual(["1"]);
  expect(await letIn({ kind: "channel", id: "C1" }, "C1")).toEqual(["1", "MEMBER", "GUEST"]);
  expect(await letIn({ kind: "channel", id: "C1" }, "C2")).toEqual(["1"]);
  expect(await letIn({ kind: "person", id: "OUTSIDER" }, "D1")).toEqual(["1", "OUTSIDER"]);
});

test("Slack applies changes made while it looks up the author of a scheduled run", async () => {
  const access = accessTo("slack");
  const rule = { kind: "channel", id: "C1", name: "Team" } as const;
  access.letIn("slack", rule);
  const lookup = Promise.withResolvers<SlackStanding>();
  const directory = {
    signedIn: () => ({ id: "T1", name: "Team" }),
    askAbout: () => lookup.promise,
  };
  const auth = new SlackAuthorization(access.for("slack"), directory, logger);
  const check = auth.stillLetsIn("U2", "C1");
  access.shutOut("slack", rule);
  lookup.resolve({ team_id: "T1" });
  expect(await check).toBe(false);
  access.letIn("slack", person("U2"));
  expect(await auth.letsIn("U2", "C1")).toBe(true);
});

test("Discord lets in by server, and by channel with its threads", () => {
  const letIn = (rule: Subject, guildId: string | null, id: string, parentId?: string): boolean => {
    const access = accessTo("discord");
    access.letIn("discord", { ...rule, name: "Rule" });
    const channel = { id, parentId, isThread: () => parentId !== undefined } as unknown as Channel;
    const admission = access.for("discord");
    expect(isLetInToDiscord(admission, "1", { guildId, channel })).toBe(true);
    return isLetInToDiscord(admission, "2", { guildId, channel });
  };
  expect(letIn({ kind: "server", id: "S" }, "S", "C")).toBe(true);
  expect(letIn({ kind: "server", id: "S" }, "other", "C")).toBe(false);
  expect(letIn({ kind: "server", id: "S" }, null, "DM")).toBe(false);
  expect(letIn({ kind: "channel", id: "C" }, "S", "C")).toBe(true);
  expect(letIn({ kind: "channel", id: "C" }, "S", "thread", "C")).toBe(true);
  expect(letIn({ kind: "channel", id: "C" }, "S", "thread", "other")).toBe(false);
  expect(letIn({ kind: "person", id: "2" }, null, "DM")).toBe(true);
});

test("Discord checks access again when a person answers a question", () => {
  const press = mock(async () => {});
  const host = { questions: { owns: () => true, press }, letsIn: () => false, logger };
  const interactions = new DiscordInteractions(host as unknown as InteractionHost);
  const button = {
    user: { id: "2" },
    isCommand: () => false,
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isButton: () => true,
    reply: async () => {},
  } as unknown as Interaction;
  expect(interactions.take(button)).toBe(true);
  expect(press).not.toHaveBeenCalled();
});

test("Discord gives a provider's sign-in link in the chat, and Wirebot's own only to who asked", async () => {
  const posted: DiscordPostOptions[] = [];
  const responder = new DiscordResponder({
    api: { postMessage: async (options: DiscordPostOptions) => String(posted.push(options)) },
    channelId: "DM",
    logger,
  } as unknown as ConstructorParameters<typeof DiscordResponder>[0]);
  const button = { label: "Open", kind: "url", url: "https://example.com/#secret" } as const;
  await responder.sendText("Sign in", { button });
  expect(posted.map(({ components }) => components?.length)).toEqual([1]);
  await responder.sendText("Sign in", { button, isPrivate: true });
  expect(JSON.stringify(posted[1])).not.toContain("secret");
  expect(posted[1]?.content).toContain("/web");
});

test("the Access page shows names as they are now, and offers only whom it can let in", async () => {
  const access = accessTo("telegram", { letIn: [{ kind: "person", id: "2" }] });
  access.for("telegram").met({ kind: "chat", id: "-100", name: "Team" });
  const anna: Known = { ...person("3"), name: "Anna", picture: "data:image/png;base64," };
  const directory = {
    kinds: ["person", "chat"] as const,
    search: async () => [person("1"), person("2"), anna],
    lookUp: async ({ id }: Subject) => {
      if (id === "2") throw new Error("Telegram is down");
      return id === "3" ? anna : undefined;
    },
  };
  const channel = { name: "telegram", directory } as unknown as MessagingChannel;
  const controller = new AccessController(access, [channel], true);
  const team = { kind: "chat", id: "-100", name: "Team" } as const;
  expect(await controller.search("telegram", "")).toMatchObject([anna, team]);

  controller.letIn({ messenger: "telegram", kind: "person", id: "3", name: "Old name" });
  expect(() => controller.letIn({ messenger: "telegram", ...team, kind: "server" })).toThrow();
  expect(() => controller.letIn({ messenger: "slack", ...team })).toThrow();
  const { messengers } = await controller.view();
  expect(messengers[0]?.rules).toEqual([
    { kind: "person", id: "2", name: "2", fixed: true },
    { ...anna, fixed: false },
  ]);
  expect(await controller.search("telegram", "")).toMatchObject([team]);
});

test("a database of before moves into its own folder, with what its log holds", () => {
  const running = newFolder();
  const old = new SqliteDatabase(join(running, "wirebot.db"));
  old.run("pragma journal_mode = wal");
  old.run("create table kept (word text)");
  old.run("insert into kept values ('still here')");
  // As one that was killed left it: closing it would write the log into the file.
  const folder = newFolder();
  cpSync(running, folder, { recursive: true });
  old.close();
  const storage = openStorage(folder, logger);
  expect(storage.all<{ word: string }>("select word from kept", {})).toEqual([
    { word: "still here" },
  ]);
  expect(Bun.file(join(folder, "wirebot.db")).size).toBe(0);
});
