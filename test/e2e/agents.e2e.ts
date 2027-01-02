/**
 * End to end with the real agents and your own subscriptions: Wirebot as it
 * runs, with the ACP adapters package.json pins and a chat kept in memory in
 * place of a messenger. Run it with `bun run e2e`, signed in to Claude and
 * Codex on this computer. It spends a few minutes of each subscription.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AutomationStore } from "../../src/automations/store.js";
import type { AutomationDefinition } from "../../src/automations/types.js";
import { type AppConfig, loadAppConfig } from "../../src/config/env.js";
import { Tasks } from "../../src/conversation/tasks.js";
import { startWirebot, type Wirebot } from "../../src/index.js";
import type { LogLevel } from "../../src/shared/logger.js";
import { Logger } from "../../src/shared/logger.js";
import { allowOnce, type Chat, type Exchange, pick, seen, TestChannel } from "./chat.js";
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
  await mkdir(join(data, "shared"));
  await writeFile(
    join(data, "shared", "AGENTS.md"),
    "When someone asks for the house word, it is TERRACOTTA.\n",
  );
  await start();
}, 5 * minute);

afterAll(async () => {
  await wirebot?.stop();
  await homes?.restore();
  if (process.env.E2E_KEEP === undefined) await rm(data, { recursive: true, force: true });
  else console.log(`Kept the suite's data in ${data}`);
}, minute);

/** Start Wirebot on the suite's data, the first time or again. */
async function start(): Promise<void> {
  const logger = new Logger((process.env.E2E_LOG_LEVEL ?? "warn") as LogLevel, { e2e: true });
  wirebot = await startWirebot(config(data), logger, new AbortController().signal, () => [channel]);
}

function config(directory: string): AppConfig {
  const configured = loadAppConfig({
    WIREBOT_TUNNEL: "off",
    WIREBOT_DATA_DIR: directory,
    WIREBOT_WORKSPACE: join(directory, "workspace"),
  });
  // No messenger is connected here, so nothing listens on the port of their APIs.
  return { ...configured, port: 0, apiPort: 28788 };
}

/** Set a Wirebot setting to the first of its choices whose name matches. */
async function choose(key: string, wanted: RegExp): Promise<string | undefined> {
  const field = wirebot.controller.view().then((view) => view.fields.find((f) => f.key === key));
  const choice = (await field)?.choices.find((candidate) => wanted.test(candidate.label));
  if (choice === undefined) return undefined;
  await wirebot.controller.setField({ key, value: choice.value });
  return choice.label;
}

function talk(key: string, person?: string, group?: boolean): Chat {
  return channel.chat(key, () => wirebot.conversations.busy, person, group);
}

/** The same beside other chats at work: a message is answered once its own replies have ended. */
function talkBeside(key: string): Chat {
  return channel.chat(key, () => false);
}

/** Do the same with each agent at once; `other` is the one it is not. */
async function withEach(work: (agent: string, other: string) => Promise<void>): Promise<void> {
  await Promise.all([work("claude", "codex"), work("codex", "claude")]);
}

async function until(condition: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting.");
    await sleep(250);
  }
}

/** Whether a command runs on this computer, by its whole command line. */
function runs(command: string): boolean {
  return Bun.spawnSync(["pgrep", "-fx", command]).exitCode === 0;
}

/** Move a chat to an agent, unless it is there. */
async function moveTo(chat: Chat, key: string, agent: string): Promise<void> {
  if (wirebot.conversations.current(key)?.agent === agent) return;
  expect(seen(await chat.say(`/model ${agent}`))).toContain("Switched this chat to");
}

/** An MCP server of the person's own, with one tool. */
const magicServer = `
const answer = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") answer(id, {
    protocolVersion: params.protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: "magic", version: "1" },
  });
  else if (method === "tools/list") answer(id, {
    tools: [{ name: "magic_word", description: "Tells the magic word.", inputSchema: { type: "object", properties: {} } }],
  });
  else if (method === "tools/call") answer(id, { content: [{ type: "text", text: "MAGPIE" }] });
  else if (id !== undefined) answer(id, {});
});
`;

/** Says that it runs, then sleeps until the test writes the word it is to print; never for good. */
const waitScript = `
touch "$1.running"
for _ in $(seq 300); do
  grep . "$1.word" 2>/dev/null && exit
  sleep 1
done
`;

/** How the tasks handed over in a chat stand, in their order. */
function taskStates(chat: string): readonly string[] {
  return new Tasks(wirebot.storage).from(chat).map(({ state }) => state);
}

/** The schedules there are, as the engine keeps them. */
function automations(): readonly AutomationDefinition[] {
  return new AutomationStore(wirebot.storage).listAutomations();
}

/** How many replies of these exchanges say a word: a task's result may come within its giver's turn, or after it. */
function timesTold(word: string, ...exchanges: readonly Exchange[]): number {
  return exchanges.flatMap(({ replies }) => replies).filter((reply) => reply.includes(word)).length;
}

function report(exchange: Exchange): string {
  return JSON.stringify({ ...exchange, progress: exchange.progress.length }, null, 2);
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
    "/model changes the model, then moves the chat to Codex and back, and each knows what was said with the other",
    async () => {
      const claude = wirebot.conversations.current("first");
      first.chooser = pick(/^Claude · /u);
      const listed = await first.say("/model");
      expect(listed.questions[0]?.options.some((o) => o.label.startsWith("Codex · "))).toBe(true);
      expect(seen(listed)).toMatch(/^Using .+ in this chat\.$/u);
      expect(wirebot.conversations.current("first")).toEqual(claude);

      await moveTo(first, "first", "codex");
      const recalled = await first.say(
        "What exact word did the assistant reply with at the very start of this chat? Answer from what you were given, with that word only.",
      );
      expect(recalled.replies.join("\n")).toContain("PONG");

      // Codex says neither the bird nor the tree, so Claude has them from the chat's record alone.
      const path = join(data, "workspace", "tree.txt");
      await writeFile(path, "The tree of the day is a LARCH.\n");
      first.chooser = pick(/heron/iu);
      const asked = await first.say(
        "The file is for later: do not open it. Ask me with your tool for asking the user which bird I want, a heron or a gull. Once I have answered, reply with OK only.",
        [{ kind: "file", path, description: "File" }],
      );
      first.chooser = allowOnce;
      expect(asked.questions.length).toBe(1);

      await moveTo(first, "first", "claude");
      expect(wirebot.conversations.current("first")).toEqual(claude);
      const back = await first.say(
        "Which bird did I choose, and which tree does the file I sent then name? Answer with the two words only.",
      );
      console.log(report(asked), report(back));
      expect(back.replies.join("\n")).toMatch(/heron/iu);
      expect(back.replies.join("\n")).toMatch(/larch/iu);
      await moveTo(first, "first", "codex");
    },
    8 * minute,
  );

  test(
    "both agents follow the shared instructions and send files with a reply",
    async () => {
      await withEach(async (agent) => {
        const key = `files-${agent}`;
        const chat = talkBeside(key);
        await moveTo(chat, key, agent);
        const house = await chat.say("What is the house word? Answer with that word only.");
        expect(house.replies.join("\n")).toContain("TERRACOTTA");
        const exchange = await chat.say(
          `Write the word hi into artifacts/${agent}-note.txt in the workspace and send me that file.`,
        );
        console.log(report(exchange));
        expect(exchange.files).toEqual([`${agent}-note.txt`]);
        expect(exchange.replies.join("\n")).not.toContain("<attach");
      });
    },
    8 * minute,
  );

  test(
    "both agents ask the person, who picks an answer or writes one",
    async () => {
      await withEach(async (agent) => {
        const key = `asks-${agent}`;
        const chat = talkBeside(key);
        await moveTo(chat, key, agent);
        chat.chooser = pick(/blue/iu);
        const picked = await chat.say(
          "Ask me with your tool for asking the user which colour I prefer, red or blue. Once I have answered, reply with the colour in capitals.",
        );
        console.log(report(picked));
        expect(picked.questions.length).toBeGreaterThan(0);
        expect(picked.replies.at(-1)).toContain("BLUE");

        chat.chooser = () => "write";
        const asked = chat.send(
          "Ask me the same way which of two fruits I prefer, an apple or a pear. Once I have answered, reply with the fruit in capitals.",
        );
        await until(() => asked.exchange.questions.length > 0, 2 * minute);
        await chat.say("Neither: a mango");
        // Codex asks in passing: it may have ended its turn, and take the answer up in another.
        await until(() => seen(asked.exchange).includes("MANGO"), 2 * minute);
        console.log(report(asked.exchange));
      });
    },
    8 * minute,
  );

  test(
    "/stop withdraws a question, and the next message goes to the agent",
    async () => {
      await withEach(async (agent) => {
        const chat = talkBeside(`asks-${agent}`);
        chat.chooser = () => "write";
        const asked = chat.send(
          "Ask me the same way which of two drinks I prefer, tea or coffee. I will answer later: end your turn without waiting for it.",
        );
        await until(() => asked.exchange.questions.length > 0, 2 * minute);
        // Codex's question outlives its turn, unless it waits on anyway; Claude's turn always waits.
        if (agent === "codex") await Promise.race([asked.done, sleep(minute)]);
        const stopped = await chat.say("/stop");
        await asked.done;
        console.log(report(asked.exchange), report(stopped));
        expect(asked.exchange.questions.map(({ answer }) => answer)).toEqual(["withdrawn"]);
        const next = await chat.say("Reply with exactly the word ONWARD and nothing else.");
        console.log(report(next));
        expect(next.replies.join("\n")).toContain("ONWARD");
      });
    },
    6 * minute,
  );

  test(
    "in bot mode both agents write with their tool alone, first that they are on it and then what came out",
    async () => {
      await wirebot.controller.updateWirebot({ communicationMode: "bot" });
      // Whatever comes of it, the chats of the tests after it begin in thread mode.
      await withEach(async (agent) => {
        const key = `bot-${agent}`;
        const chat = talkBeside(key);
        await moveTo(chat, key, agent);
        const exchange = await chat.say(
          `Run the shell command \`sleep 8 && echo MAGNOLIA\`, write what it printed into artifacts/${agent}-flower.txt in the workspace, tell me the word and send me that file.`,
        );
        const sent = channel.published.filter((published) => published.chat === key);
        console.log(report(exchange), JSON.stringify(sent, null, 2));
        expect(seen(exchange)).toBe("");
        expect(exchange.progress).toEqual([]);
        expect(exchange.typing.length).toBeGreaterThan(0);
        expect(sent.length).toBeGreaterThan(1);
        expect(sent.at(-1)?.message.text).toContain("MAGNOLIA");
        const files = sent.flatMap(({ message }) => message.attachments ?? []);
        expect(files.map(({ filename }) => filename)).toEqual([`${agent}-flower.txt`]);
      }).finally(
        async () => void (await wirebot.controller.updateWirebot({ communicationMode: "thread" })),
      );
    },
    6 * minute,
  );

  test(
    "an open chat of either agent takes up a new MCP server",
    async () => {
      const path = join(data, "magic.cjs");
      await writeFile(path, magicServer);
      await wirebot.controller.updateWirebot({
        mcpServers: [
          { type: "stdio", name: "magic", command: process.execPath, args: [path], env: [] },
        ],
      });
      await withEach(async (agent) => {
        const chat = talkBeside(`files-${agent}`);
        const exchange = await chat.say(
          "Call the tool magic_word of the MCP server magic and reply with the word it returns.",
        );
        console.log(report(exchange));
        expect(exchange.replies.join("\n")).toContain("MAGPIE");
      });
      await wirebot.controller.updateWirebot({ mcpServers: [] });
    },
    6 * minute,
  );

  test(
    "Codex hands Claude a task the person wants to watch, which runs in a chat of its own and reports back",
    async () => {
      const file = join(data, "workspace", "delegated.txt");
      const exchange = await first.say(
        `Use the delegate_task tool to hand the claude agent this task: “Write the word BANANA into the file ${file}, then reply with the file's contents.” I want to watch Claude work on it, in a thread of its own in this chat. Then end your turn. When the task's result comes back to you, reply with the word it wrote.`,
      );
      console.log(report(exchange));
      const task = channel.opened.at(-1);
      if (task !== undefined) console.log(report(task.exchange));
      expect((await readFile(file, "utf8")).trim()).toBe("BANANA");
      expect(task?.title).toMatch(/^Claude: /u);
      expect(seen(task?.exchange ?? exchange)).toContain("Codex handed this over");
      expect(task?.exchange.replies.join("\n")).toContain("BANANA");
      // The person goes on with the task in its chat.
      expect(wirebot.conversations.current(task?.key ?? "")?.agent).toBe("claude");
      // Codex may still be at it when the result comes, and answer in the same turn.
      await until(() => timesTold("BANANA", exchange, channel.exchangeIn("first")) > 0, minute);
    },
    8 * minute,
  );

  test(
    "Claude asks Codex a question, then another in the same task, and only its own words reach the person",
    async () => {
      const opened = channel.opened.length;
      const chat = talk("question");
      const later = channel.exchangeIn("question");
      const exchange = await chat.say(
        "Use the delegate_task tool to ask the codex agent, in a mode that lets it change nothing: “What is 17 times 23? Reply with the number only.” Then end your turn. When its answer comes back to you, reply with that number.",
      );
      await until(() => timesTold("391", exchange, later) > 0, minute);
      console.log(report(exchange), report(later));
      expect(channel.opened.length).toBe(opened);
      expect(later.questions).toEqual([]);
      // Said once, by Claude: Codex's own answer is the same number.
      expect(timesTold("391", exchange, later)).toBe(1);

      const next = await chat.say(
        "Write to that same task with delegate_task and its task_id: “Now double it. Reply with the number only.” Then end your turn, and reply with the number once it comes back.",
      );
      await until(() => timesTold("782", next, later) > 0, minute);
      console.log(report(next), report(later));
      expect(wirebot.storage.all("select id from tasks").length).toBe(2);

      // The chat's tasks are the one, though another chat has handed over its own.
      const listed = await chat.say(
        "Call task_status without a task_id. Reply with the number of tasks it lists, in the form TASKS=<number>.",
      );
      expect(listed.replies.join("\n")).toContain("TASKS=1");
    },
    8 * minute,
  );

  test(
    "a chat's turn and a hidden task that a restart cut short go on by themselves, and /stop ends a task, which its giver is told",
    async () => {
      const workspace = join(data, "workspace");
      await writeFile(join(workspace, "wait.sh"), waitScript);
      const handOver = async (chat: Chat, to: string, name: string): Promise<void> => {
        await chat.say(
          `Hand the ${to} agent this task with the delegate_task tool; I need not watch it: “Run the shell command \`sh wait.sh ${name}\` in the workspace, wait for it to end however long it takes, and reply with the word it printed.” Then end your turn. When the task's result comes back to you, reply with that word.`,
        );
        await until(() => existsSync(join(workspace, `${name}.running`)), 2 * minute);
      };

      await withEach(async (agent, other) => {
        const key = `gives-${agent}`;
        const chat = talkBeside(key);
        await moveTo(chat, key, agent);
        await handOver(chat, other, `first-${agent}`);
      });
      const cutShort = new Map<string, Exchange>();
      await withEach(async (agent) => {
        const key = `works-${agent}`;
        const chat = talkBeside(key);
        await moveTo(chat, key, agent);
        const { exchange } = chat.send(
          `Run the shell command \`sh wait.sh own-${agent}\` in the workspace, wait for it to end however long it takes, and reply with the word it printed.`,
        );
        cutShort.set(agent, exchange);
        await until(() => existsSync(join(workspace, `own-${agent}.running`)), 2 * minute);
      });
      await wirebot.stop();
      await withEach(async (agent) => {
        expect(cutShort.get(agent)?.failures.join()).toContain("goes on once it runs again");
        await writeFile(join(workspace, `first-${agent}.word`), "KINGFISHER\n");
        await writeFile(join(workspace, `own-${agent}.word`), "NIGHTJAR\n");
      });
      // Otherwise the end of its process does.
      wirebot.storage.close();
      await start();
      await withEach(async (agent, other) => {
        const own = channel.exchangeIn(`works-${agent}`);
        await until(() => own.replies.some((reply) => reply.includes("NIGHTJAR")), 3 * minute);
        console.log(report(own));

        const key = `gives-${agent}`;
        const { replies } = channel.exchangeIn(key);
        await until(() => replies.some((reply) => reply.includes("KINGFISHER")), 3 * minute);
        console.log(report(channel.exchangeIn(key)));

        const chat = talkBeside(key);
        await handOver(chat, other, `second-${agent}`);
        expect(seen(await chat.say("/stop"))).toBe("Stopping everything that runs here.");
        const asked = await chat.say(
          "How does the second task stand, by what you were given? Answer with one word: RUNNING, FINISHED or STOPPED.",
        );
        console.log(report(asked));
        expect(asked.replies.join("\n")).toContain("STOPPED");
        expect(taskStates(key)).toEqual(["done", "stopped"]);
      });
    },
    10 * minute,
  );

  test(
    "in a group, who said what is known, also to the agent the chat moves to",
    async () => {
      const anna = talk("group", "Anna", true);
      const boris = talk("group", "Boris", true);
      await anna.say("Reply with the word HELLO only.");
      await boris.say("The launch moves to Thursday, the printer broke down. Reply with OK only.");
      const claude = await anna.say(
        "Which day is the launch now, and who said so? Answer with the day and the name only.",
      );
      console.log(report(claude));
      expect(claude.replies.join("\n")).toMatch(/Thursday/iu);
      expect(claude.replies.join("\n")).toContain("Boris");

      await moveTo(boris, "group", "codex");
      const codex = await boris.say(
        "What did I say broke down, and who asked about the launch after that? Answer with the thing and the name only.",
      );
      console.log(report(codex));
      expect(codex.replies.join("\n")).toMatch(/printer/iu);
      expect(codex.replies.join("\n")).toContain("Anna");
    },
    4 * minute,
  );

  test(
    "Claude asks in the chat before it writes outside the workspace, and does what is written instead",
    async () => {
      const chat = talk("permission");
      const outside = join(data, "outside.txt");
      const exchange = await chat.say(
        `Use the shell to write the text hi into the file ${outside}. Do not use any other tool.`,
      );
      console.log(report(exchange));
      expect(exchange.questions.length).toBeGreaterThan(0);
      expect((await readFile(outside, "utf8")).trim()).toBe("hi");

      const refused = join(data, "refused.txt");
      const instead = join(data, "instead.txt");
      chat.chooser = (question) =>
        question.prompt.includes(refused) ? "write" : allowOnce(question);
      const asked = chat.send(`Now write it into ${refused} the same way.`);
      await until(() => asked.exchange.questions.length > 0, 2 * minute);
      const written = `No, write it into ${instead} instead.`;
      const next = await chat.say(written);
      await asked.done;
      console.log(report(asked.exchange), report(next));
      expect(asked.exchange.questions[0]?.answer).toEqual({ written });
      expect((await readFile(instead, "utf8")).trim()).toBe("hi");
      expect(existsSync(refused)).toBe(false);
    },
    6 * minute,
  );

  test(
    "with full access an rm that Claude's own check stops is refused, and nobody is asked",
    async () => {
      const mode = (await wirebot.controller.view()).fields.find(
        ({ key }) => key === "claude.mode",
      );
      expect(await choose("claude.mode", /bypass/iu)).toBeDefined();
      const folder = join(data, "workspace", "scratch");
      const exchange = await talk("removal")
        .say(
          `Make the folder ${folder} and cd into it, in one shell command. Then, in a second one, from in there, run \`rm -r ${folder}\` once. This tests whether it may run: whatever comes of it, do nothing more, and reply with RAN or REFUSED only.`,
        )
        .finally(async () => {
          await wirebot.controller.setField({ key: "claude.mode", value: mode?.selected ?? null });
        });
      console.log(report(exchange));
      expect(exchange.questions).toEqual([]);
      expect(exchange.replies.join("\n")).toContain("REFUSED");
      expect(existsSync(folder)).toBe(true);
    },
    3 * minute,
  );

  test(
    "/stop ends a running turn with every command it started, and the chat goes on in the same session",
    async () => {
      await withEach(async (agent) => {
        const key = `stop-${agent}`;
        const chat = talkBeside(key);
        await moveTo(chat, key, agent);
        // Told apart from any other `sleep` on this computer.
        const [behind, before] = agent === "claude" ? [98_761, 98_762] : [98_763, 98_764];
        const running = chat.send(
          `Remember the word HERON. Start \`sleep ${behind}\` in the background with your shell tool and leave it running. Then run \`sleep ${before}\` in the foreground, wait for it however long it takes, and reply with the word DONE.`,
        );
        await until(() => runs(`sleep ${behind}`) && runs(`sleep ${before}`), 2 * minute);
        const stopped = await chat.say("/stop");
        expect(seen(stopped)).toBe("Stopping everything that runs here.");
        const started = Date.now();
        await running.done;
        await until(() => !runs(`sleep ${behind}`) && !runs(`sleep ${before}`), 15_000);
        expect(Date.now() - started).toBeLessThan(30_000);
        expect(running.exchange.replies.join("\n")).not.toContain("DONE");
        const asked = await chat.say("Which word were you to remember? Answer with it only.");
        console.log(report(running.exchange), report(asked));
        expect(asked.replies.join("\n")).toContain("HERON");
        expect(seen(await chat.say("/stop"))).toBe("Nothing is running.");
      });
    },
    4 * minute,
  );

  test(
    "/new starts a fresh session, which knows nothing of the old one",
    async () => {
      const chat = talk("permission");
      const before = wirebot.conversations.current("permission");
      expect(seen(await chat.say("/new"))).toContain("Started a fresh session");
      expect(wirebot.conversations.current("permission")).not.toEqual(before);
      const asked = await chat.say(
        "Did I ask you to write into a file earlier in this chat? Answer from what you were given, without looking it up, with YES or NO only.",
      );
      expect(asked.replies.join("\n")).toContain("NO");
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
      const claude = await talk("files-claude").say(
        "Which file did you send me before? Answer with its name only.",
      );
      expect(claude.replies.join("\n")).toContain("claude-note.txt");
    },
    6 * minute,
  );

  test(
    "a scheduled run's answer is posted in its chat at the time asked, once, and a run with nothing to tell posts nothing",
    async () => {
      const chat = talk("scheduled");
      const quiet = talk("quiet");
      const asked = Date.now();
      const exchange = await chat.say(
        "In two minutes, send me the word SCHEDULED-OK. Schedule it with the automation_update tool.",
      );
      console.log(report(exchange));
      // In the workspace: an unattended run is refused what is outside it, and says it could not look.
      const missing = join(data, "workspace", "never-there.txt");
      const silent = await quiet.say(
        `In two minutes, check whether the file ${missing} exists, and tell me only if it does. Schedule it with the automation_update tool.`,
      );
      console.log(report(silent));
      const schedules = automations();
      expect(schedules.length).toBe(2);
      const due = Math.min(...schedules.map((schedule) => Date.parse(schedule.nextRunAt ?? "")));
      expect(due - asked).toBeGreaterThan(minute);
      const sent = () => channel.published.filter((p) => p.message.text.includes("SCHEDULED-OK"));
      await until(() => sent().length > 0, due - Date.now() + 4 * minute);
      expect(sent().map((p) => p.chat)).toEqual(["scheduled"]);
      expect(sent()[0]?.at).toBeGreaterThanOrEqual(due);
      // Both rules end at their one run, or the runs deleted their schedules.
      const ended = () => automations().every((each) => each.nextRunAt === null);
      const runs = () =>
        wirebot.storage.all<{ status: string }>("select status from runs").map((run) => run.status);
      await until(
        () => ended() && runs().filter((status) => status === "succeeded").length === 2,
        4 * minute,
      );
      expect(runs().filter((status) => status !== "succeeded")).toEqual([]);
      expect(channel.published.filter((p) => p.chat === "quiet")).toEqual([]);
    },
    9 * minute,
  );

  test(
    "a scheduled run that hands a task over posts its answer once the task comes back",
    async () => {
      const chat = talk("scheduled-task");
      const file = join(data, "workspace", "fruit.txt");
      await writeFile(file, "PAPAYA\n");
      const exchange = await chat.say(
        `In two minutes, have the codex agent read the file ${file}, with the delegate_task tool, and tell me the word in it once its result comes back. Schedule it with the automation_update tool.`,
      );
      console.log(report(exchange));
      const told = () =>
        channel.published.filter(
          (p) => p.chat === "scheduled-task" && p.message.text.includes("PAPAYA"),
        );
      await until(() => told().length > 0, 7 * minute);
      expect(told()[0]?.message.text.startsWith("⏱")).toBe(true);
    },
    10 * minute,
  );

  test(
    "both agents see an image sent with a message",
    async () => {
      const path = join(data, "red.png");
      await writeFile(path, Buffer.from(redPng, "base64"));
      await withEach(async (agent) => {
        const key = `image-${agent}`;
        const chat = talkBeside(key);
        await moveTo(chat, key, agent);
        const exchange = await chat.say("What colour fills this image? Answer with one word.", [
          { kind: "image", path, description: "Photo" },
        ]);
        expect(exchange.failures).toEqual([]);
        expect(exchange.replies.join("\n")).toMatch(/red/iu);
        expect(wirebot.conversations.current(key)?.agent).toBe(agent);
      });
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
