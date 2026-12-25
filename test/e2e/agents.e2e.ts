/**
 * End to end with the real agents and your own subscriptions: Wirebot as it
 * runs, with the ACP adapters `agents/` pins and a chat kept in memory in
 * place of a messenger. Run it with `bun run e2e`, signed in to Claude and
 * Codex on this computer. It spends a few minutes of each subscription.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { AppConfig } from "../../src/config/env.js";
import { startWirebot, type Wirebot } from "../../src/index.js";
import type { LogLevel } from "../../src/shared/logger.js";
import { Logger } from "../../src/shared/logger.js";
import { type Chat, type Exchange, seen, TestChannel } from "./chat.js";
import { type BorrowedHomes, borrowHomes } from "./homes.js";

const minute = 60_000;
/** A 32×32 PNG filled with red. */
const redPng =
  "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR42mO4ICBAU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAGFgwC4HDqGmAAAAAElFTkSuQmCC";
const channel = new TestChannel();
let homes: BorrowedHomes;
let data: string;
let wirebot: Wirebot;

beforeAll(async () => {
  homes = await borrowHomes();
  data = await mkdtemp(join(tmpdir(), "wirebot-e2e-"));
  const logger = new Logger((process.env.E2E_LOG_LEVEL ?? "warn") as LogLevel, { e2e: true });
  wirebot = await startWirebot(config(data), logger, () => [channel]);
}, 5 * minute);

afterAll(async () => {
  await wirebot?.stop();
  await homes?.restore();
  if (process.env.E2E_KEEP === undefined) await rm(data, { recursive: true, force: true });
  else console.log(`Kept the suite's data in ${data}`);
}, minute);

function config(directory: string): AppConfig {
  return {
    telegram: undefined,
    telegramApiBase: "https://api.telegram.org",
    telegramPollTimeout: 30,
    slack: undefined,
    discord: undefined,
    publicUrl: undefined,
    tunnelMode: "off",
    container: false,
    dataDirectory: directory,
    toolchainsDirectory: undefined,
    assetsDirectory: undefined,
    // Installed as on a first start, from agents/bun.lock.
    agentsDirectory: undefined,
    skillsDirectory: undefined,
    agents: undefined,
    workspace: join(directory, "workspace"),
    host: "127.0.0.1",
    port: 0,
    logLevel: "warn",
  };
}

/** Set a Wirebot setting to the first of its choices whose name matches. */
async function choose(key: string, wanted: RegExp): Promise<string | undefined> {
  const field = wirebot.controller.view().then((view) => view.fields.find((f) => f.key === key));
  const choice = (await field)?.choices.find((candidate) => wanted.test(candidate.label));
  if (choice === undefined) return undefined;
  await wirebot.controller.setField({ key, value: choice.value });
  return choice.label;
}

function talk(key: string, person?: string): Chat {
  return channel.chat(key, () => wirebot.conversations.busy, person);
}

async function until(condition: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting.");
    await sleep(250);
  }
}

/** The schedules on file, as the engine keeps them. */
async function automations(): Promise<
  { readonly name: string; readonly nextRunAt: string | null; readonly lastRunAt: string | null }[]
> {
  const stored = JSON.parse(await readFile(join(data, "automations.json"), "utf8"));
  return Object.values(stored.automations);
}

function report(exchange: Exchange): string {
  return JSON.stringify(
    { ...exchange, progress: exchange.progress.length, choices: exchange.choices },
    null,
    2,
  );
}

describe("Wirebot with the real agents", () => {
  let first: Chat;

  test(
    "both agents are signed in",
    async () => {
      const status = seen(await talk("status").say("/status"));
      expect(status).toContain("Codex: signed in");
      expect(status).toContain("Claude: signed in");
      const view = await wirebot.controller.view();
      expect(view.agents.map((agent) => [agent.id, agent.signedIn])).toEqual([
        ["codex", true],
        ["claude", true],
      ]);
      const keys = view.fields.map((field) => field.key);
      expect(keys).toContain("agent");
      expect(keys).toContain("codex.model");
      expect(keys).toContain("claude.model");
    },
    minute,
  );

  test(
    "settings choose the agent for new chats and its starting options",
    async () => {
      await wirebot.controller.setField({ key: "agent", value: "claude" });
      // Quick answers keep the suite short; they also prove the starting options reach new sessions.
      expect(await choose("claude.model", /haiku|sonnet/iu)).toBeDefined();
      expect(await choose("codex.reasoning_effort", /^low/iu)).toBeDefined();
      // The mode Wirebot gives Claude outside a container, whatever this computer's own default.
      expect(await choose("claude.mode", /accept/iu)).toBeDefined();
      const view = await wirebot.controller.view();
      expect(view.fields.find((field) => field.key === "agent")?.selected).toBe("claude");
    },
    minute,
  );

  test(
    "Claude answers in a new chat",
    async () => {
      first = talk("first");
      const exchange = await first.say("Reply with exactly the word PONG and nothing else.");
      expect(exchange.failures).toEqual([]);
      expect(exchange.replies.join("\n")).toContain("PONG");
      expect(wirebot.conversations.current("first")?.agent).toBe("claude");
      const status = seen(await first.say("/status"));
      expect(status).toMatch(/This chat: Claude · /u);
    },
    3 * minute,
  );

  test(
    "a message sent during a turn reaches it",
    async () => {
      const long = first.send(
        "Run the shell command `sleep 6 && echo first-done` and tell me what it printed.",
      );
      await until(() => long.exchange.progress.length > 0, minute);
      const followUp = first.send("Also end your answer with the word BANANA.");
      await Promise.all([long.done, followUp.done]);
      const both = `${seen(long.exchange)}\n${seen(followUp.exchange)}`;
      expect(both).toContain("first-done");
      expect(both).toContain("BANANA");
    },
    4 * minute,
  );

  test(
    "/model changes the model, then moves the chat to Codex",
    async () => {
      const current = wirebot.conversations.current("first");
      first.chooser = (_prompt, options) =>
        options.find((option) => /^Claude · /u.test(option.label))?.id ?? "decline";
      const listed = await first.say("/model");
      expect(listed.choices[0]?.options.some((o) => o.label.startsWith("Codex · "))).toBe(true);
      expect(seen(listed)).toMatch(/^Using .+ in this chat\.$/u);
      expect(wirebot.conversations.current("first")).toEqual(current);

      const switched = await first.say("/model codex");
      expect(seen(switched)).toContain("Switched this chat to Codex");
      expect(wirebot.conversations.current("first")?.agent).toBe("codex");
      const recalled = await first.say(
        "What exact word did the assistant reply with at the very start of this chat? Answer with that word only.",
      );
      expect(recalled.replies.join("\n")).toContain("PONG");
    },
    6 * minute,
  );

  test(
    "Codex hands Claude a task the person wants to watch, which runs in a chat of its own and reports back",
    async () => {
      const file = join(data, "workspace", "delegated.txt");
      const exchange = await first.say(
        `Use the delegate_task tool to hand the claude agent this task: “Write the word BANANA into the file ${file}, then reply with the file's contents.” I want to watch Claude work on it, in a thread of its own in this chat. React to my message with 👍 using react_to_last_message, then end your turn. When the task's result comes back to you, reply with the word it wrote.`,
      );
      console.log(report(exchange));
      const task = channel.opened.at(-1);
      if (task !== undefined) console.log(report(task.exchange));
      expect(exchange.reactions.length).toBeGreaterThan(0);
      expect((await readFile(file, "utf8")).trim()).toBe("BANANA");
      expect(task?.title).toMatch(/^Claude: /u);
      expect(seen(task?.exchange ?? exchange)).toContain("Codex handed this to Claude");
      expect(task?.exchange.replies.join("\n")).toContain("BANANA");
      // The person goes on with the task in its chat.
      expect(wirebot.conversations.current(task?.key ?? "")?.agent).toBe("claude");
      expect(exchange.replies.at(-1)).toContain("BANANA");
    },
    8 * minute,
  );

  test(
    "Claude asks Codex a read-only question, and only its own words reach the person",
    async () => {
      const opened = channel.opened.length;
      const exchange = await talk("question").say(
        "Use the delegate_task tool with read_only set to ask the codex agent: “What is 17 times 23? Reply with the number only.” Then end your turn. When its answer comes back to you, reply with that number.",
      );
      console.log(report(exchange));
      expect(channel.opened.length).toBe(opened);
      expect(exchange.texts).toEqual([]);
      // Said once, by Claude: Codex's own answer is the same number.
      expect(exchange.replies.filter((reply) => reply.includes("391")).length).toBe(1);
      expect(exchange.replies.at(-1)).toContain("391");
    },
    8 * minute,
  );

  test(
    "Claude asks in the chat before it writes outside the workspace",
    async () => {
      const chat = talk("permission");
      const outside = join(data, "outside.txt");
      const exchange = await chat.say(
        `Use the shell to write the text hi into the file ${outside}. Do not use any other tool.`,
      );
      console.log(report(exchange));
      expect(exchange.choices.length).toBeGreaterThan(0);
      expect((await readFile(outside, "utf8")).trim()).toBe("hi");
    },
    4 * minute,
  );

  test(
    "/stop ends a running turn",
    async () => {
      const chat = talk("stop");
      const running = chat.send(
        "Run the shell command `sleep 120`, then reply with the word DONE.",
      );
      await until(() => running.exchange.progress.some((p) => p.actions.length > 0), 2 * minute);
      const stopped = await chat.say("/stop");
      expect(seen(stopped)).toBe("Stopping the current turn.");
      const started = Date.now();
      await running.done;
      expect(Date.now() - started).toBeLessThan(30_000);
      expect(running.exchange.replies.join("\n")).not.toContain("DONE");
    },
    4 * minute,
  );

  test(
    "/new starts a fresh session and /back returns to the old one",
    async () => {
      const chat = talk("permission");
      const before = wirebot.conversations.current("permission");
      expect(seen(await chat.say("/new"))).toContain("Started a fresh session");
      expect(wirebot.conversations.current("permission")).not.toEqual(before);
      expect(seen(await chat.say("/back"))).toContain("Returned to the previous session");
      expect(wirebot.conversations.current("permission")).toEqual(before);
      const help = seen(await chat.say("/help"));
      expect(help).toContain("/model");
    },
    2 * minute,
  );

  test(
    "restarted agents pick their chats up where they were",
    async () => {
      await wirebot.conversations.restartAgents();
      const codex = await first.say(
        "Which word did Claude write into the file in the task you handed it? Answer with the word only.",
      );
      expect(codex.replies.join("\n")).toContain("BANANA");
      const claude = await talk("permission").say(
        "Which file did you write to before? Answer with its full path only.",
      );
      expect(claude.replies.join("\n")).toContain("outside.txt");
    },
    6 * minute,
  );

  test(
    "Claude writes to another person's chat",
    async () => {
      const mira = await talk("mira", "Mira").say("Hi! Reply with the word HELLO only.");
      expect(mira.failures).toEqual([]);
      const exchange = await talk("messenger").say(
        "Find Mira's chat with the chats tool and send her the word POSTED-OK with send_message. Then reply DONE.",
      );
      console.log(report(exchange));
      const posted = channel.published.filter((sent) => sent.message.text.includes("POSTED-OK"));
      expect(posted.map((sent) => sent.target.id)).toEqual(["mira"]);
      expect(exchange.replies.join("\n")).toContain("DONE");
    },
    4 * minute,
  );

  test(
    "a scheduled run writes to its chat at the time asked, once",
    async () => {
      const chat = talk("scheduled");
      const asked = Date.now();
      const exchange = await chat.say(
        "In two minutes, send me the word SCHEDULED-OK. Schedule it with the automation_update tool.",
      );
      console.log(report(exchange));
      const schedules = await automations();
      expect(schedules.length).toBe(1);
      const [schedule] = schedules;
      const due = Date.parse(schedule?.nextRunAt ?? "");
      expect(due - asked).toBeGreaterThan(minute);
      const sent = () => channel.published.filter((p) => p.message.text.includes("SCHEDULED-OK"));
      await until(() => sent().length > 0, due - Date.now() + 4 * minute);
      expect(sent().map((p) => p.target.id)).toEqual(["scheduled"]);
      expect(sent()[0]?.at).toBeGreaterThanOrEqual(due);
      // The rule ends at its one run, or the run deleted its schedule.
      await until(() => wirebot.conversations.busy === false, minute);
      const [after] = await automations();
      expect(after?.nextRunAt ?? null).toBeNull();
      const stored = JSON.parse(await readFile(join(data, "automations.json"), "utf8"));
      const statuses = Object.values(stored.runs).map((run) => (run as { status: string }).status);
      expect(statuses.filter((status) => status !== "succeeded")).toEqual([]);
    },
    9 * minute,
  );

  test(
    "both agents see an image sent with a message",
    async () => {
      const path = join(data, "red.png");
      await writeFile(path, Buffer.from(redPng, "base64"));
      for (const agent of ["claude", "codex"]) {
        const chat = talk(`image-${agent}`);
        // New chats start on Claude, as the settings test chose.
        if (agent === "codex") {
          expect(seen(await chat.say("/model codex"))).toContain("Switched this chat");
        }
        const exchange = await chat.say("What colour fills this image? Answer with one word.", [
          { kind: "image", path, description: "Photo" },
        ]);
        expect(exchange.failures).toEqual([]);
        expect(exchange.replies.join("\n")).toMatch(/red/iu);
        expect(wirebot.conversations.current(`image-${agent}`)?.agent).toBe(agent);
      }
    },
    4 * minute,
  );

  test(
    "usage reports each agent's limits",
    async () => {
      const usage = await wirebot.controller.usage();
      console.log(JSON.stringify(usage, null, 2));
      expect(usage.map((agent) => agent.id)).toEqual(["codex", "claude"]);
    },
    minute,
  );
});
