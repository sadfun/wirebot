import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcpAgent } from "../src/acp/agent.js";
import type { Agents } from "../src/agents/registry.js";
import { AgentSettings } from "../src/agents/settings.js";
import { PendingQuestions } from "../src/channels/questions.js";
import type { InboundMessage, Question } from "../src/core/channel.js";
import { settingsCommand } from "../src/core/settings-command.js";
import { WirebotSettingsStore } from "../src/core/settings-store.js";
import { Logger } from "../src/shared/logger.js";
import { openStorage } from "../src/storage/schema.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const effort = {
  configId: "effort",
  name: "Effort",
  description: "How long it thinks",
  type: "select",
  currentValue: "medium",
  options: ["low", "medium", "high"].map((value) => ({ value, name: value })),
};
const codex = {
  id: "codex",
  name: "Codex",
  sessionSetup: async () => ({ configOptions: [effort], availableCommands: [] }),
} as unknown as AcpAgent;
const claude = {
  id: "claude",
  name: "Claude",
  sessionSetup: async () => await Promise.reject(new Error("not signed in")),
} as unknown as AcpAgent;

/** What `/config` asks and says when its questions are answered so; undefined passes one on. */
async function config(...answers: readonly (string | undefined)[]) {
  const folder = mkdtempSync(join(tmpdir(), "wirebot-settings-command-"));
  folders.push(folder);
  const store = new WirebotSettingsStore(openStorage(folder, new Logger("error")));
  const list = [codex, claude];
  const agents = {
    list: () => list,
    find: (id: string) => list.find((agent) => agent.id === id),
    get: () => codex,
    starting: (chosen: string | null) => list.find((agent) => agent.id === chosen) ?? codex,
  } as unknown as Agents;
  const asked: Question[] = [];
  const said: string[] = [];
  await settingsCommand(new AgentSettings(agents, store), {
    address: { channel: "slack", key: "slack:D1:main", isPrivate: true, isGuest: false },
    responder: {
      ask: async (question: Question) => {
        asked.push(question);
        const label = answers[asked.length - 1];
        const option = question.options.find((candidate) => candidate.label === label);
        if (label !== undefined && option === undefined) throw new Error(`Nobody offers ${label}`);
        return option === undefined ? undefined : [option.id];
      },
      sendText: async (text: string) => void said.push(text),
    },
  } as unknown as InboundMessage);
  return { asked, said, settings: store.read() };
}

describe("/config in the chat", () => {
  test("asks which setting, then the value, and saves it", async () => {
    const { asked, said, settings } = await config("Codex: Effort", "high");
    const [which, value] = asked;
    expect(which?.prompt).toContain("⚠️ Claude: not signed in");
    expect(which?.skippable).toBe(true);
    expect(which?.options.map(({ label, description }) => [label, description])).toEqual([
      ["Provider for new chats", "Codex"],
      ["Codex: Effort", "medium"],
    ]);
    expect(value?.prompt).toBe("**Codex: Effort** — current: medium\n\nHow long it thinks");
    expect(value?.options.map(({ label }) => label)).toEqual(["low", "✓ medium", "high", "← Back"]);
    expect(asked).toHaveLength(2);
    expect(said).toEqual([
      "✅ Saved. New chats start with it. Send /wirebot config to change another setting.",
    ]);
    expect(settings.agentOptions).toEqual({ codex: { effort: "high" } });
  });

  test("goes back to the settings, and ends when a question is passed on", async () => {
    const back = await config("Codex: Effort", "← Back", "Provider for new chats", "Claude");
    expect(back.asked).toHaveLength(4);
    expect(back.settings).toMatchObject({ defaultAgent: "claude", agentOptions: {} });

    for (const answers of [[undefined], ["Codex: Effort", undefined]]) {
      const left = await config(...answers);
      expect(left.asked).toHaveLength(answers.length);
      expect(left.said).toEqual([]);
      expect(left.settings.agentOptions).toEqual({});
    }
  });

  test("is to be sent again when Wirebot restarts amid it; an agent's question still takes an answer", async () => {
    const closed: string[] = [];
    const open = new PendingQuestions<undefined>(
      async (_question, outcome) => void closed.push(outcome),
    );
    const [settings] = (await config(undefined)).asked;
    const questions: readonly Partial<Question>[] = [settings ?? {}, { written: "answer" }, {}];
    for (const question of questions) {
      const asked = { prompt: "Which one?", options: [], ...question };
      void open.ask("U1", asked, undefined, async () => undefined);
    }
    await Bun.sleep(0);
    await open.closeAll();

    expect(closed).toEqual([
      "Wirebot restarted. Send /wirebot config to try again.",
      "Wirebot restarted. Send me your answer to go on.",
      "Wirebot restarted.",
    ]);
  });
});
