import { afterEach, expect, spyOn, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionKey } from "../src/conversation/session.js";
import { SessionRecords } from "../src/conversation/session-records.js";
import { reference, until, wirebot } from "./fixtures/wirebot.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Wirebot on data of its own, and once more on what it had written by a crash. */
function lives() {
  const folder = mkdtempSync(join(tmpdir(), "wirebot-work-test-"));
  const copy = `${folder}-again`;
  folders.push(folder, copy);
  const sessions = new Set<string>();
  const again = () => {
    cpSync(folder, copy, { recursive: true });
    return wirebot(copy, sessions);
  };
  return { first: wirebot(folder, sessions), again, folder };
}

const chat = "slack:C1:1.1";
const ann = reference("user", "ann");
const conversation = reference("conversation", chat);
const soon = () => ({
  name: "Watch",
  prompt: "old words",
  run_at: new Date(Date.now() + 40).toISOString(),
});

test("after a restart, a chat goes on with what was cut short before it hears of a task's end", async () => {
  const { first, again } = lives();
  void first.say(chat, "ann", "hand it over");
  const given = await first.asked("hand it over");
  const session = await until(() => first.conversations.live(chat));
  await first.delegations.begin(session, { agent: "codex", task: "dig" });
  given.answer("handed over");
  void first.say(chat, "ben", "long work");
  await first.asked("long work");
  (await first.asked("dig")).answer("dug");
  await until(() => first.tasks.untold().length > 0);
  const second = again();
  second.start();
  const cut = await second.asked("");
  expect(cut.text).toContain("long work");
  cut.answer("done");
  expect((await second.asked("")).text).toContain("dug");
});

test("whose message still waits as Wirebot stops is told to send it again", async () => {
  const { first } = lives();
  const opened = Promise.withResolvers<void>();
  first.waits.opening = async () => await opened.promise;
  const sent = first.say(chat, "ann", "hello");
  await first.conversations.interruptScheduled();
  opened.resolve();
  await expect(sent).rejects.toThrow("Send this again once it runs.");
});

test("a run does what its schedule says by the time its session is open", async () => {
  const { first } = lives();
  const opened = Promise.withResolvers<void>();
  first.waits.opening = async () => await opened.promise;
  const { id } = first.schedules.create(soon(), { owner: ann, conversation });
  await Bun.sleep(50);
  first.start();
  // Its session opens: it runs, and waits for nothing.
  await until(() => first.schedules.find(id).running);
  first.schedules.update(id, { prompt: "new words" });
  opened.resolve();
  await until(() => !first.schedules.find(id).running);
  first.look();
  (await first.asked("new words")).answer("seen to");
  await until(() => first.said.length > 0);
  expect(first.said).toEqual([`${chat}: ⏱ Watch\n\nseen to`]);
});

test("who writes in a schedule is not refused because someone paused it", () => {
  const { first } = lives();
  const run_at = new Date(Date.now() + 60_000).toISOString();
  const { id, revision } = first.schedules.create(
    { ...soon(), run_at },
    { owner: ann, conversation },
  );
  first.schedules.update(id, { status: "paused" }, revision);
  first.schedules.update(id, { prompt: "Ann's words" }, revision);
  const late = () => first.schedules.update(id, { prompt: "Ben's words" }, revision);
  expect(late).toThrow("This schedule changed since you opened it.");
});

test("a chat hears that a run no longer goes on with what a task of its brought", async () => {
  const { first, again } = lives();
  const { id } = first.schedules.create(soon(), { owner: ann, conversation });
  await Bun.sleep(50);
  first.start();
  const { session, answer } = await first.asked("old words");
  answer("handed over");
  await until(() => first.said.length > 0);
  const [found] = first.storage.all<{ id: string }>("select id from runs where schedule = $id", {
    id,
  });
  const run = {
    id: found?.id ?? "",
    name: "Watch",
    apart: true,
    agent: "codex",
    sessionId: session,
  };
  const report = { key: "further", agent: "codex", chat, connector: "slack", owner: ann, run };
  first.turns.goesOn(first.turns.wait(report, "the task has finished"), report);
  // Cut short by as many restarts as it may be.
  first.storage.run("update turns set turn = json_set(turn, '$.restarts', 3)");
  const second = again();
  second.start();
  await until(() => second.said.length > 0);
  expect(second.said).toEqual([
    `${chat}: ⏱ Watch\n\nScheduled run failed: Wirebot restarted before it was done.`,
  ]);
});

test("runs that a restart cut short go on before new ones, and three are at work at once", async () => {
  const { first, again } = lives();
  const due = async (at: typeof first, ...names: readonly string[]) => {
    for (const name of names) {
      at.schedules.create({ ...soon(), name, prompt: name }, { owner: ann, conversation });
    }
    await Bun.sleep(50);
  };
  await due(first, "Ants", "Bees", "Cats");
  first.start();
  for (const name of ["Ants", "Bees", "Cats"]) await first.asked(name);
  const second = again();
  await due(second, "Dogs", "Eels");
  second.start();
  const working = () => second.storage.all("select 1 from turns where state = 'working'").length;
  for (const [at, name] of ["Ants", "Bees", "Cats", "Dogs", "Eels"].entries()) {
    const expected = Math.min(5 - at, 3);
    await until(() => {
      second.look();
      return working() === expected;
    });
    await Bun.sleep(10);
    expect(working()).toBe(expected);
    (await second.asked(name)).answer("done");
    await until(() => second.said.length === at + 1);
  }
});

test("a task that two people wrote to ends, and is told to who wrote last", async () => {
  const { first } = lives();
  const live = (key: string) => until(() => first.conversations.live(key));
  void first.say(chat, "ann", "hand it over");
  const given = await first.asked("hand it over");
  const outer = { agent: "codex", task: "the outer work" };
  await first.delegations.begin(await live(chat), outer);
  given.answer("handed over");
  const working = await first.asked("the outer work");
  const [{ id } = { id: "" }] = first.tasks.from(chat);
  const inner = { agent: "codex", task: "the inner work" };
  await first.delegations.begin(await live(`task:${id}`), inner);
  working.answer("waits for the inner one");
  await until(() => first.said.length === 1);
  // Now it works for Ben, and the inner one still for Ann.
  void first.say(chat, "ben", "add to it");
  const added = await first.asked("add to it");
  await first.delegations.followUp(await live(chat), id, "one thing more");
  added.answer("added");
  (await first.asked("one thing more")).answer("noted");
  (await first.asked("the inner work")).answer("inner result");
  (await first.asked("inner result")).answer("outer result");
  (await first.asked("outer result")).answer("all done");
  await until(() => first.said.length === 3);
  expect(first.said.at(-1)).toBe(`${chat}: all done`);
  expect(first.tasks.find(id)).toMatchObject({ state: "done", reported: true });
});

test("in bot mode a chat gets what its agent sends, and nothing else it writes", async () => {
  const { first, again } = lives();
  first.preferences.update((current) => ({ ...current, communicationMode: "bot" }));
  void first.say(chat, "ann", "why is it red?");
  const asked = await first.asked("why is it red?");
  // Who wrote is about to be answered.
  expect(new Set(first.typing)).toEqual(new Set([chat]));
  asked.calls("bun test");
  first.typing.length = 0;
  asked.calls("wirebot: send_to_user");
  expect(first.typing).toEqual([chat]);
  await first.sendToUser(chat, "Checking now.");
  asked.answer("My own notes.");
  await until(() => first.conversations.live(chat)?.busy === false);
  expect(first.said).toEqual([`${chat}: Checking now.`]);
  // The chat's record tells another agent what was said there, and what was not.
  const record = first.transcripts.since(chat, "").filter(({ role }) => role === "agent");
  expect(record.map(({ text, unsent }) => [text, unsent])).toEqual([
    ["Checking now.", undefined],
    ["My own notes.", true],
  ]);

  // The output of an agent's own command comes as plain text, with nobody to send it, amid other work too.
  void first.say(chat, "ann", "fix it");
  await first.asked("fix it");
  await first.sendToUser(chat, "On it.");
  void first.say(chat, "ann", "/context");
  (await first.asked("/context")).answer("10% used");
  await until(() => first.said.length > 2);
  expect(first.said.at(-1)).toBe(`${chat}: 10% used`);

  // A session keeps the mode it began in, as its system prompt tells of it, after a restart too.
  first.preferences.update((current) => ({ ...current, communicationMode: "thread" }));
  await until(() => first.conversations.live(chat)?.busy === false);
  const second = again();
  void second.say(chat, "ann", "and now?");
  (await second.asked("and now?")).answer("still my own");
  await until(() => second.conversations.live(chat)?.busy === false);
  expect(second.said).toEqual([]);
  await second.conversations.reset({ conversationKey: chat, connector: "slack" });
  void second.say(chat, "ann", "anew");
  (await second.asked("anew")).answer("green");
  await until(() => second.said.length > 0);
  expect(second.said).toEqual([`${chat}: green`]);
});

test("in bot mode a run's last message is posted all the same, and its agent sends none itself", async () => {
  const { first } = lives();
  first.preferences.update((current) => ({ ...current, communicationMode: "bot" }));
  void first.say(chat, "ann", "watch it");
  (await first.asked("watch it")).answer("");
  const session = await until(() => first.conversations.live(chat));
  await until(() => !session.busy);
  // A heartbeat waits until its chat has been quiet for a while.
  first.storage.run("update entries set entry = json_set(entry, '$.at', '2026-01-01T00:00:00Z')");
  first.schedules.create(soon(), { owner: ann, conversation, session: sessionKey(session.ref) });
  await Bun.sleep(50);
  first.start();
  const run = await first.asked("old words");
  await expect(first.sendToUser(chat, "Seen to.")).rejects.toThrow("as your last message");
  run.answer("seen to");
  await until(() => first.said.length > 0);
  expect(first.said).toEqual([`${chat}: ⏱ Watch\n\nseen to`]);
});

test("in bot mode nothing more is sent of work that was stopped", async () => {
  const { first } = lives();
  first.preferences.update((current) => ({ ...current, communicationMode: "bot" }));
  void first.say(chat, "ann", "build it");
  const asked = await first.asked("build it");
  const upload = Promise.withResolvers<void>();
  first.waits.publishing = async () => await upload.promise;
  const sent = first.sendToUser(chat, "The build.");
  const next = first.sendToUser(chat, "And its log.");
  await Bun.sleep(5);
  await first.conversations.stop(chat);
  upload.resolve();
  expect(await sent).toBe("Sent.");
  await expect(next).rejects.toThrow("was stopped");
  asked.answer("");
  await until(() => first.conversations.live(chat) === undefined);
  expect(first.said).toEqual([`${chat}: The build.`]);
});

test("in bot mode a command's output comes alone, whatever its agent saw and sent before", async () => {
  const { first } = lives();
  first.preferences.update((current) => ({ ...current, communicationMode: "bot" }));
  void first.say(chat, "ann", "look at it");
  const image = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };
  (await first.asked("look at it")).calls("Read", [{ type: "content", content: image }]);
  const upload = Promise.withResolvers<void>();
  first.waits.publishing = async () => await upload.promise;
  // The second waits behind the first, which is on its way as the command comes.
  const sent = [first.sendToUser(chat, "Looking."), first.sendToUser(chat, "Still looking.")];
  await Bun.sleep(5);
  void first.say(chat, "ann", "/context");
  const command = await first.asked("/context");
  upload.resolve();
  await Promise.all(sent);
  command.answer("10% used");
  await until(() => first.conversations.live(chat)?.busy === false);
  expect(first.said).toEqual([`${chat}: Looking.`, `${chat}: Still looking.`, `${chat}: 10% used`]);
  const output = first.transcripts.since(chat, "").at(-1);
  expect([output?.text, output?.files]).toEqual(["10% used", undefined]);
});

test("in bot mode a task's words come back to who handed it over, though a file went after them", async () => {
  const { first, folder } = lives();
  writeFileSync(join(folder, "report.md"), "# Report");
  first.preferences.update((current) => ({ ...current, communicationMode: "bot" }));
  void first.say(chat, "ann", "hand it over");
  const given = await first.asked("hand it over");
  const session = await until(() => first.conversations.live(chat));
  await first.delegations.begin(session, { agent: "codex", task: "dig", start_in_chat: chat });
  given.answer("");
  const digging = await first.asked("dig");
  await first.sendToUser(`${chat}:own`, "Found the leak.");
  await first.sendToUser(`${chat}:own`, '<attach path="report.md"/>');
  digging.answer("");
  expect((await first.asked("dig")).text).toContain("Found the leak.\n\n[Files sent: report.md]");
});

test("a task's last message is what it said since it was last written to", async () => {
  const { first } = lives();
  void first.say(chat, "ann", "hand it over");
  const given = await first.asked("hand it over");
  const session = await until(() => first.conversations.live(chat));
  await first.delegations.begin(session, { agent: "codex", task: "draw it", start_in_chat: chat });
  given.answer("");
  const drawing = await first.asked("draw it");
  // Its work took in a message of the person's, and answered it with a chart alone.
  const at = new Date().toISOString();
  for (const entry of [
    { role: "agent", text: "Still checking." },
    { role: "user", name: "Ann", text: "just the chart" },
    { role: "agent", text: "", files: ["image-1.png"] },
  ] as const) {
    first.transcripts.append(`${chat}:own`, { at, ...entry });
  }
  drawing.answer("");
  const ended = (await first.asked("has finished")).text;
  expect(ended).toEndWith("Its last message:\n\n[Files sent: image-1.png]");
});

test("a session that cannot be kept as it opens is not left open", async () => {
  const { first } = lives();
  first.preferences.update((current) => ({ ...current, communicationMode: "bot" }));
  const full = spyOn(SessionRecords.prototype, "noteBotMode").mockImplementation(() => {
    throw new Error("The disk is full.");
  });
  try {
    await first.say(chat, "ann", "hello").catch(() => undefined);
  } finally {
    full.mockRestore();
  }
  expect(first.sessions.all()).toEqual([]);
});
