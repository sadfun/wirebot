import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  return { first: wirebot(folder, sessions), again };
}

const chat = "slack:C1:1.1";
const request = { conversationKey: chat, connector: "slack" };
const ann = reference("user", "ann");
const conversation = reference("conversation", chat);
const soon = () => ({
  name: "Watch",
  prompt: "old words",
  run_at: new Date(Date.now() + 40).toISOString(),
});

test("after a restart, messages that waited go to the agent as they came, in their order", async () => {
  const { first, again } = lives();
  void first.say(chat, "ann", "long work");
  await first.asked("long work");
  void first.say(chat, "ben", "the first", { context: { "reply.text": "what Ben answers" } });
  void first.say(chat, "cleo", "the second");
  const second = again();
  second.waits.letIn = async (person) => {
    if (person === "ann") await Bun.sleep(20);
    return true;
  };
  second.start();
  const cut = await second.asked("cut your turn short");
  expect(cut.text).toContain("long work");
  cut.answer("done");
  const waited = await second.asked("the first");
  expect(waited.text).toContain("what Ben answers");
  expect(waited.text).not.toContain("cut your turn short");
  waited.answer("one");
  (await second.asked("the second")).answer("two");
  await until(() => second.said.length === 3);
  expect(second.said).toEqual([`${chat}: done`, `${chat}: one`, `${chat}: two`]);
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

test("what follows /new is not for the session left, also after a crash before the next is open", async () => {
  const { first, again } = lives();
  void first.say(chat, "ann", "hello");
  const before = await first.asked("hello");
  before.answer("hi");
  await until(() => first.said.length > 0);
  first.waits.opening = async () => await new Promise(() => undefined);
  void first.conversations.reset(request);
  void first.say(chat, "ann", "a new matter");
  const second = again();
  second.start();
  expect((await second.asked("a new matter")).session).not.toBe(before.session);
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

test("a heartbeat that is due goes after what a restart cut short in its chat", async () => {
  const { first, again } = lives();
  void first.say(chat, "ann", "long work");
  await first.asked("long work");
  const { agent, sessionId } = first.conversations.current(chat) ?? {};
  const session = `${agent}/${sessionId}`;
  const { id } = first.schedules.create(soon(), { owner: ann, conversation, session });
  // What was said is long ago.
  first.storage.run("update entries set entry = json_set(entry, '$.at', '2027-01-01T00:00:00Z')");
  await Bun.sleep(50);
  const second = again();
  second.start();
  const cut = await second.asked("");
  expect(cut.text).toContain("long work");
  expect(second.schedules.find(id).reason).toBe("The conversation is busy.");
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
