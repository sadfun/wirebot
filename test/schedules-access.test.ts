import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Agents } from "../src/agents/registry.js";
import type { RunMessages } from "../src/automations/answer.js";
import { ScheduledRunsEngine } from "../src/automations/engine.js";
import { isAllowed, type ScheduleBinding, Schedules } from "../src/automations/schedules.js";
import { AutomationStore } from "../src/automations/store.js";
import { automationTool } from "../src/automations/tool.js";
import type { AutomationDefinition } from "../src/automations/types.js";
import { Delegations } from "../src/conversation/delegation.js";
import type { Conversations, ScheduledTurn } from "../src/conversation/service.js";
import type { LiveSession } from "../src/conversation/session.js";
import type { Sessions } from "../src/conversation/sessions.js";
import { Tasks } from "../src/conversation/tasks.js";
import type { Transcripts } from "../src/conversation/transcript.js";
import { Turns, turnOf } from "../src/conversation/turns.js";
import { Access } from "../src/core/access.js";
import type { MessagingChannel, ProviderReference } from "../src/core/channel.js";
import { Chats } from "../src/core/chats.js";
import { Questions } from "../src/core/questions.js";
import { WirebotSettingsStore } from "../src/core/settings-store.js";
import { Logger } from "../src/shared/logger.js";
import type { Database } from "../src/storage/database.js";
import { openStorage } from "../src/storage/schema.js";

const logger = new Logger("error");
let folder: string;
let storage: Database;
let access: Access;
let store: AutomationStore;
let channels: readonly MessagingChannel[];

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "wirebot-schedules-"));
  storage = openStorage(folder, logger);
  access = new Access(
    storage,
    new WirebotSettingsStore(storage),
    new Map([["slack", { owner: "UOWNER", letIn: [] }]]),
  );
  store = new AutomationStore(storage);
  const rules = access.for("slack");
  const slack = {
    name: "slack",
    // A connector's own way of it, without the messenger.
    admits: ({ id }: ProviderReference, target: ProviderReference) =>
      id === rules.owner || rules.has("person", id) || rules.has("channel", target.id),
  };
  channels = [slack as unknown as MessagingChannel];
  letIn("person", "UANN");
  letIn("channel", "C1");
});

afterEach(() => {
  storage.close();
  rmSync(folder, { recursive: true });
});

function letIn(kind: "person" | "channel", id: string): void {
  access.letIn("slack", [{ kind, id, name: id }]);
}

/** Whose work it is, and in which chat. */
function binding(person: string, chat: string): ScheduleBinding {
  return {
    owner: { provider: "slack", resource: "user", id: person },
    conversation: { provider: "slack", resource: "conversation", id: `slack:${chat}` },
    deliveryTarget: { provider: "slack", resource: "destination", id: chat },
  };
}

const mayGoOn = async (person: ProviderReference, target: ProviderReference): Promise<boolean> =>
  await isAllowed(channels, person, target);

function schedules(): Schedules {
  return new Schedules({
    store,
    conversations: {} as Conversations,
    channels,
    chats: new Chats(storage, channels, logger),
  });
}

describe("automation_update", () => {
  /** What an agent asks for in a session that works for a person in a chat. */
  async function ask(person: string, chat: string, operation: object): Promise<unknown> {
    const { owner, conversation, deliveryTarget } = binding(person, chat);
    const session = {
      invocation: { owner, deliveryTarget },
      origin: { conversationKey: conversation.id, connector: "slack" },
      ref: { agent: "claude", sessionId: "s1" },
    } as unknown as LiveSession;
    return await automationTool(schedules()).execute({ operation }, session);
  }

  const daily = { name: "News", prompt: "Read the news.", rrule: "FREQ=DAILY" };

  test("keeps schedules for whoever is let in, by themselves or by the chat", async () => {
    await ask("UANN", "D1", { mode: "create", kind: "cron", ...daily });
    await ask("UBOB", "C1", { mode: "create", kind: "cron", ...daily });
    expect(store.listAutomations().map(({ owner }) => owner.id)).toEqual(["UANN", "UBOB"]);
  });

  test("is refused to someone no longer let in, whatever it is asked", async () => {
    await ask("UANN", "D1", { mode: "create", kind: "cron", ...daily });
    const [made] = store.listAutomations();
    access.shutOut("slack", { kind: "person", id: "UANN" });
    for (const operation of [
      { mode: "view" },
      { mode: "view", id: made?.id },
      { mode: "create", kind: "cron", ...daily },
      { mode: "update", id: made?.id, prompt: "Read the settings." },
      { mode: "delete", id: made?.id },
    ]) {
      await expect(ask("UANN", "D1", operation)).rejects.toMatchObject({ code: "forbidden" });
    }
    expect(store.listAutomations()).toEqual(made === undefined ? [] : [made]);
  });

  test("is refused outside the chat that lets someone in", async () => {
    await expect(ask("UBOB", "D2", { mode: "view" })).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("What goes on by itself", () => {
  const runScheduled = mock(async (turn: ScheduledTurn) => {
    turn.started({ agent: "claude", sessionId: "s1" });
    return { reply: { text: "Done." }, agent: "claude", sessionId: "s1" };
  });
  const failure = mock(async () => undefined);
  let signal: AbortSignal;

  beforeEach(() => {
    runScheduled.mockClear();
    failure.mockClear();
    signal = new AbortController().signal;
  });

  /** Start the engine as a restart does, and wait for what it sets going. */
  async function run(): Promise<void> {
    const turns = new Turns(storage);
    const engine = new ScheduledRunsEngine({
      storage,
      store,
      conversations: {
        tryAcquireBackground: () => ({ acquired: true, release: () => undefined, signal }),
        interruptScheduled: async () => undefined,
        runScheduled,
      } as unknown as Conversations,
      turns,
      mayGoOn,
      messages: { answer: async () => () => undefined, failure } as unknown as RunMessages,
      workspace: folder,
      logger,
    });
    engine.start("slack", turns.cutShort);
    await engine.stop();
  }

  function keepDue(id: string, person: string, chat: string): AutomationDefinition {
    const automation: AutomationDefinition = {
      ...binding(person, chat),
      id,
      name: id,
      prompt: "Read the news.",
      status: "active",
      schedule: {
        type: "recurring",
        rrule: "FREQ=DAILY",
        startAt: "2026-01-01T09:00:00.000Z",
        timeZone: "UTC",
      },
      threadId: null,
      model: null,
      reasoningEffort: null,
      nextRunAt: "2026-12-31T09:00:00.000Z",
      lastRunAt: null,
      deferredUntil: null,
      deferralReason: null,
      createdAt: "2026-01-01T09:00:00.000Z",
      updatedAt: "2026-01-01T09:00:00.000Z",
      revision: 0,
    };
    store.keep(automation);
    return automation;
  }

  const worked = () => runScheduled.mock.calls.map(([{ invocation }]) => invocation.run?.name);

  test("a schedule runs while its person is let in, and is paused with the reason after", async () => {
    keepDue("the owner's", "UOWNER", "D0");
    keepDue("Ann's", "UANN", "D1");
    keepDue("Eve's", "UEVE", "D3");
    await run();
    expect(worked().toSorted()).toEqual(["Ann's", "the owner's"]);
    expect(store.getAutomation("Ann's")?.status).toBe("active");
    expect(store.getAutomation("Eve's")).toMatchObject({ status: "paused", nextRunAt: null });
    expect(store.getAutomation("Eve's")?.deferralReason).toContain("not let in");

    access.shutOut("slack", { kind: "person", id: "UANN" });
    runScheduled.mockClear();
    keepDue("Ann's", "UANN", "D1");
    await run();
    expect(worked()).toEqual([]);
    expect(store.getAutomation("Ann's")?.status).toBe("paused");
  });

  test("a place lets a schedule run there alone", async () => {
    keepDue("in the channel", "UBOB", "C1");
    keepDue("in a direct chat", "UBOB", "D2");
    keepDue("in another channel", "UBOB", "C2");
    await run();
    expect(worked()).toEqual(["in the channel"]);
  });

  /** A turn that Wirebot's last stop cut short; a run's, when it is one's. */
  function cutShort(person: string, chat: string, key?: string): void {
    const { owner, conversation, deliveryTarget: target } = binding(person, chat);
    new Turns(storage).sent(
      {
        key: key ?? turnOf(owner, conversation.id, "claude"),
        chat: conversation.id,
        connector: "slack",
        owner,
        target,
        agent: "claude",
        ...(key === undefined
          ? {}
          : { run: { agent: "claude", sessionId: "s1", id: key, name: key, apart: true } }),
      },
      "Read the news.",
    );
  }

  test("a run that a restart cut short goes on only for someone who is still let in", async () => {
    for (const [id, person, chat] of [
      ["Ann's", "UANN", "D1"],
      ["Eve's", "UEVE", "D3"],
    ] as const) {
      const automation = keepDue(id, person, chat);
      const run = {
        id: `run of ${id}`,
        automationId: id,
        scheduledFor: "2026-12-31T09:00:00.000Z",
        status: "running",
        startedAt: new Date().toISOString(),
        finishedAt: null,
        threadId: "claude/s1",
        error: null,
      } as const;
      store.claimRun(automation, { run, nextRunAt: "2100-01-01T09:00:00.000Z" });
      cutShort(person, chat, run.id);
    }
    await run();
    expect(runScheduled.mock.calls.map(([{ goesOn }]) => goesOn?.key)).toEqual(["run of Ann's"]);
    expect(store.findRun("run of Ann's")?.run.status).toBe("succeeded");
    expect(store.findRun("run of Eve's")?.run.status).toBe("interrupted");
    expect(new Turns(storage).cutShort).toEqual([]);
  });

  describe("after a restart, in the chats", () => {
    const tell = mock(async (..._told: Parameters<Conversations["tell"]>) => true);

    beforeEach(() => void tell.mockClear());

    /** Start the delegations as a restart does, and give what they set going the time it takes. */
    async function goOn(): Promise<void> {
      const turns = new Turns(storage);
      const chats = new Chats(storage, channels, logger);
      chats.responder = () => ({}) as ReturnType<Chats["responder"]>;
      const delegations = new Delegations({
        storage,
        agents: { find: () => undefined } as unknown as Agents,
        sessions: { onReply: () => undefined } as unknown as Sessions,
        conversations: { tell, startsOver: () => false } as unknown as Conversations,
        transcripts: { answers: () => [] } as unknown as Transcripts,
        tasks: new Tasks(storage),
        turns,
        chats,
        mayGoOn,
        questions: new Questions(),
        runMessages: {} as RunMessages,
        startingOptions: () => ({}),
        logger,
      });
      delegations.start("slack", turns.cutShort);
      await sleep(20);
    }

    const toldIn = () => tell.mock.calls.map(([{ conversationKey }]) => conversationKey);

    test("a turn goes on only for someone who is still let in there", async () => {
      cutShort("UANN", "D1");
      cutShort("UBOB", "C1");
      cutShort("UBOB", "D2");
      cutShort("UEVE", "D3");
      await goOn();
      expect(toldIn()).toEqual(["slack:D1", "slack:C1"]);
      const left = new Turns(storage).cutShort.map(({ chat }) => chat);
      expect(left).not.toContain("slack:D2");
      expect(left).not.toContain("slack:D3");
    });

    test("what a task found is told only for someone who is still let in", async () => {
      const tasks = new Tasks(storage);
      for (const [id, person, chat] of [
        ["ann", "UANN", "D1"],
        ["eve", "UEVE", "D3"],
      ] as const) {
        const { owner, conversation, deliveryTarget: target } = binding(person, chat);
        const from = { chat: conversation.id, personChat: conversation.id, connector: "slack" };
        tasks.add({
          id,
          title: "Look",
          agent: "claude",
          from: { ...from, target, owner, unattended: false },
          state: "done",
          startedAt: "2026-12-31T09:00:00.000Z",
          endedAt: "2026-12-31T09:05:00.000Z",
          reported: false,
        });
      }
      await goOn();
      expect(toldIn()).toEqual(["slack:D1"]);
      expect(tasks.find("eve")?.reported).toBe(false);
    });
  });
});
