import { Database as SqliteDatabase } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutomationStore } from "../src/automations/store.js";
import type { AutomationDefinition } from "../src/automations/types.js";
import { discordChannelOf } from "../src/channels/discord/chat.js";
import { slackPlaceOf } from "../src/channels/slack/inbound.js";
import { telegramPlaceOf } from "../src/channels/telegram/references.js";
import { SessionRecords } from "../src/conversation/session-records.js";
import { Tasks } from "../src/conversation/tasks.js";
import { Transcripts } from "../src/conversation/transcript.js";
import { type NewTurn, Turns } from "../src/conversation/turns.js";
import { Chats } from "../src/core/chats.js";
import { ConversationStore } from "../src/core/conversation-store.js";
import { WirebotSettingsStore } from "../src/core/settings-store.js";
import { Logger } from "../src/shared/logger.js";
import { openStorage } from "../src/storage/schema.js";

const logger = new Logger("error");
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function newFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), "wirebot-storage-test-"));
  folders.push(folder);
  return folder;
}

// What 0.6.1 and 0.5.1 kept, as their own stores write it. An update takes it over once, and has no second
// try: what stands here changes only where one of them turns out to have written something else.
const chat = "telegram:42";
const codex = { agent: "codex", sessionId: "c-1" };
const claude = { agent: "claude", sessionId: "a-1" };
const owner = { provider: "telegram", resource: "user", id: "42" };
const target = { provider: "telegram", resource: "destination", id: "42" };
const nine = "2026-12-30T09:00:00.000Z";
const ten = "2026-12-30T10:00:00.000Z";
const schedule = {
  id: "backup",
  owner,
  conversation: target,
  deliveryTarget: target,
  name: "Backup",
  prompt: "Back up",
  status: "active",
  schedule: { type: "once", runAt: ten, timeZone: "Europe/Berlin" },
  threadId: null,
  model: null,
  reasoningEffort: null,
  nextRunAt: null,
  lastRunAt: ten,
  deferredUntil: null,
  deferralReason: null,
  createdAt: nine,
  updatedAt: nine,
  revision: 0,
};
const run = {
  id: "claimed",
  automationId: "backup",
  scheduledFor: ten,
  status: "running",
  startedAt: ten,
  finishedAt: null,
  threadId: null,
  error: null,
};

function keep(folder: string, name: string, version: number, kept: object): void {
  writeFileSync(join(folder, name), JSON.stringify({ version, ...kept }));
}

test("all that 0.6 kept arrives, once", () => {
  const folder = newFolder();
  const settings = {
    remoteClientContext: false,
    defaultAgent: "claude",
    agentOptions: { codex: { model: "gpt-5" } },
    mcpServers: [],
  };
  keep(folder, "settings.json", 2, settings);

  const sessions = { codex: { sessionId: "c-1", seen: 2 }, claude: { sessionId: "a-1", seen: 1 } };
  const conversations = {
    [chat]: { active: "claude", sessions, start: 0 },
    "slack:C1": { active: null, sessions: {}, start: 7 },
  };
  keep(folder, "conversations.json", 4, { conversations });

  const options = [["model", "gpt-5"]];
  const instructions = "213c22ed7234eb11116e1e88f314c73c";
  const sessionRecords = { "codex/c-1": { options, instructions, usedAt: nine } };
  keep(folder, "sessions.json", 1, { sessions: sessionRecords });

  const at = { chat, connector: "telegram", owner, target };
  const from = { ...codex, id: "begun", name: "Backup", apart: true };
  const turn = { ...at, key: from.id, agent: "codex", run: from, words: ["Back up"], restarts: 0 };
  // A task's that nobody sees: its target was the person's chat, which now its task alone names.
  const unseen = { ...turn, key: "task:dig 42 codex", chat: "task:dig", run: undefined };
  keep(folder, "turns.json", 1, { turns: [turn, unseen] });

  const task = {
    id: "look",
    title: "Look",
    agent: "codex",
    opened: { key: "telegram:42/7", title: "Look", target: { ...target, id: "42/7" } },
    from: { ...at, personChat: chat, run: from, unattended: true },
    state: "working",
    startedAt: nine,
    reported: false,
  };
  const hidden = { ...task, id: "dig", opened: undefined };
  keep(folder, "tasks.json", 1, { tasks: [task, hidden] });

  const going = { ...schedule, id: "going" };
  const begun = { ...run, id: "begun", automationId: "going", threadId: "codex/c-1" };
  const over = { ...schedule, id: "over" };
  const ended = { ...run, id: "ended", automationId: "over", status: "succeeded", finishedAt: ten };
  keep(folder, "automations.json", 2, {
    automations: { backup: schedule, going },
    runs: { claimed: run, begun, ended },
    finished: { over },
  });

  const known = { channel: "telegram", title: "Anna", direct: true, target, people: ["Anna"] };
  keep(folder, "chats.json", 1, { chats: { [chat]: { ...known, lastActive: ten } } });

  const said = [
    { at: nine, role: "user", name: "Anna", agent: "codex", session: "c-1", text: "Hello" },
    { at: nine, role: "agent", session: "c-1", did: ["Ran ls"], text: "Two\u2028lines" },
    { at: ten, role: "user", name: "Anna", agent: "claude", session: "a-1", text: "And you?" },
  ];
  const [first, second, third] = said.map((entry) => JSON.stringify(entry));
  const lines = [
    first,
    second?.replace("\u2028", "\\u2028"),
    // Two that are no entries for 0.6.1 either: one a crash cut short, one of a beta with a raw U+2028.
    '{"at":"2026-12-30T09:0',
    JSON.stringify({ at: nine, role: "user", text: "Cut\u2028in two" }),
    third,
  ];
  mkdirSync(join(folder, "transcripts"));
  const name = "65d845547d3df3f13741413da574f3a2.jsonl";
  writeFileSync(join(folder, "transcripts", name), lines.map((line) => `\n${line}\n`).join(""));

  const database = openStorage(folder, logger);
  expect(new WirebotSettingsStore(database).read()).toMatchObject(settings);

  const store = new ConversationStore(database);
  expect(store.active(chat)).toEqual(claude);
  expect(store.session(chat, "codex")).toEqual(codex);
  expect([store.seen(chat, codex), store.seen(chat, claude)]).toEqual([2, 1]);
  expect([store.active("slack:C1"), store.seen("slack:C1", codex)]).toEqual([undefined, 7]);

  const records = new SessionRecords(database);
  expect<unknown>(records.options(codex)).toEqual(options);
  expect(records.hasInstructions(codex, "Be brief.")).toBe(true);

  const transcripts = new Transcripts(database, join(folder, "records"));
  const entries = said.map((entry, index) => ({ ...entry, index }));
  expect<unknown>(transcripts.unseen(chat, "another", 0)).toEqual({ entries, length: 3 });

  expect(new Turns(database).cutShort).toMatchObject([turn, { chat: "task:dig" }]);
  const tasks = new Tasks(database);
  expect<unknown>(tasks.at("telegram:42/7")).toEqual(task);
  const worksFor = [chat, "telegram:42/7", "task:dig"].map((each) => tasks.personChat(each));
  expect(worksFor).toEqual([chat, "telegram:42/7", chat]);
  expect(new Chats(database, [], logger).titleOf(chat)).toBe("Anna");

  const schedules = new AutomationStore(database);
  expect(schedules.listAutomations().map(({ id }) => id)).toEqual(["backup", "going"]);
  expect<unknown>(schedules.findRun("ended")).toEqual({ run: ended, automation: over });
  expect<unknown>(schedules.findRun("begun")).toEqual({ run: begun, automation: going });
  // It has no session yet, so it had not begun: it is due again, or the only run there is would be lost.
  const due = { ...schedule, nextRunAt: ten };
  expect<unknown>(schedules.getAutomation("backup")).toEqual(due);
  database.close();

  const again = openStorage(folder, logger);
  expect<unknown>(new AutomationStore(again).getAutomation("backup")).toEqual(due);
  expect(new Transcripts(again, join(folder, "records")).length(chat)).toBe(3);
});

test("a run that 0.7.0-beta6 left under way keeps to its schedule's model", () => {
  const folder = newFolder();
  const database = openStorage(folder, logger);
  const going = { ...schedule, id: "going", model: "gpt-6" };
  new AutomationStore(database).keep(going as unknown as AutomationDefinition);
  const begun = { id: "begun", automationId: "going", status: "running", threadId: "codex/c-1" };
  database.run("insert into runs (id, run) values ('begun', $run)", { run: JSON.stringify(begun) });
  const run = { id: "begun", name: "Backup", apart: false, ...codex };
  const turn = { key: "begun", agent: "codex", chat, connector: "telegram", owner, run };
  new Turns(database).wait(turn as NewTurn, "go on");
  new AutomationStore(database);
  expect(new Turns(database).cutShort[0]?.run?.options).toEqual({ model: "gpt-6" });
});

test("what 0.5 kept arrives too", () => {
  const folder = newFolder();
  keep(folder, "settings.json", 1, { remoteClientContext: false });
  const thread = { activeThreadId: "c-1", previousThreadIds: [] };
  keep(folder, "conversations.json", 2, { conversations: { [chat]: thread } });
  const rule = { rrule: "FREQ=DAILY", startAt: nine, timeZone: "Europe/Berlin" };
  const automations = {
    backup: { ...schedule, schedule: rule, notificationPolicy: "always" },
  };
  keep(folder, "automations.json", 1, { automations, runs: {}, notifications: {} });

  const database = openStorage(folder, logger);
  expect(new WirebotSettingsStore(database).read().remoteClientContext).toBe(false);
  expect(new ConversationStore(database).active(chat)).toEqual(codex);
  const recurring = { ...schedule, schedule: { type: "recurring", ...rule } };
  expect<unknown>(new AutomationStore(database).listAutomations()).toEqual([recurring]);
});

test("the key of a chat that any version kept says where to write", () => {
  const chatId = -100_123;
  expect(
    ["telegram:42:0", "telegram:-100123:7", "telegram:-100123:direct:9"].map(telegramPlaceOf),
  ).toEqual([
    { chatId: 42, destination: { kind: "chat" } },
    { chatId, destination: { kind: "topic", messageThreadId: 7 } },
    { chatId, destination: { kind: "directMessagesTopic", directMessagesTopicId: 9 } },
  ]);
  expect(slackPlaceOf("slack:D1:main")).toEqual({ channel: "D1", threadTs: undefined });
  expect(slackPlaceOf("slack:C1:1772355600.000100")).toEqual({
    channel: "C1",
    threadTs: "1772355600.000100",
  });
  expect(discordChannelOf("discord:501000000000000001")).toBe("501000000000000001");
  // Neither a guest's call nor a task that nobody sees is a place.
  expect(["telegram:guest:77", "task:dig"].map(telegramPlaceOf)).toEqual([undefined, undefined]);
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
