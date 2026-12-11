import { expect, test } from "bun:test";
import type { Api } from "grammy";
import { TelegramResponder } from "../src/channels/telegram/reply.js";
import { parseProviderUpdate } from "../src/codex/providers.js";
import type { CodexAppServer } from "../src/codex/rpc.js";
import { CodexService } from "../src/codex/service.js";
import { silentStream, ThreadSession } from "../src/codex/thread-session.js";
import { ConversationStore } from "../src/core/conversation-store.js";
import type { ThreadItem } from "../src/generated/codex/v2/ThreadItem.js";
import { spendSummary } from "../src/miniapp/shared.js";
import { deferred, withTimeout } from "../src/shared/async.js";
import { Logger } from "../src/shared/logger.js";

test("provider patches preserve omitted fields and explicit clears, and reject inline credentials", () => {
  const parseProviderPatch = (settings: unknown) => {
    const update = parseProviderUpdate({ action: "save", expectedVersion: null, settings });
    if (update.action === "save") return update.settings;
  };
  const patch = { type: "customGateway", providerId: "local", envKey: null };
  expect(parseProviderPatch(patch)).toEqual(patch);
  for (const entry of [
    { apiKey: "secret" },
    { baseUrl: "https://user:secret@example.com" },
    { baseUrl: "https://example.com/?token=secret" },
    { envKey: "not a key" },
    { envKey: "WIREBOT_MCP_TOKEN" },
    { envKey: "OPENAI_API_KEY" },
  ]) {
    expect(() => parseProviderPatch({ ...patch, ...entry })).toThrow("Invalid provider settings");
  }
});

test("spending caps retain decimal amounts and distinguish unlimited USD from credits", () => {
  const limit = {
    unit: "usd",
    used: "5.00",
    limit: "unlimited",
    remainingPercent: 100,
    resetsAt: 0,
  } as const;
  expect(spendSummary(limit)).toBe("5.00 USD used · no spend cap");
  expect(spendSummary({ ...limit, unit: "credit", limit: "10" })).toBe("5.00 of 10 credits used");
});

test("account reminders match the signed-in user and workspace and never disclose their IDs", async () => {
  const action = { label: "Review", url: "https://chatgpt.com/settings" };
  const notice = {
    userId: "private-user",
    accountId: "private-account",
    title: "Security",
    description: "Check setup",
    action,
  };
  const rpc = {
    onNotification: () => {},
    onExit: () => {},
    setServerRequestHandler: () => {},
    request: async () => ({ notice }),
  } as unknown as CodexAppServer;
  const logger = new Logger("error");
  const service = new CodexService(
    rpc,
    new ConversationStore("unused", logger),
    ".",
    ".",
    ".",
    logger,
  );
  expect(await service.securityReminder("other")).toBeUndefined();
  expect(await service.securityReminder(notice.userId, "other")).toBeUndefined();
  expect(await service.securityReminder(notice.userId, notice.accountId)).toBe(
    "Security\nCheck setup\nReview: https://chatgpt.com/settings",
  );
  action.url = "https://chatgpt.com.example.org/";
  expect(await service.securityReminder(notice.userId)).toBeUndefined();
});

test("hidden and blocked answers override partial text and never deliver generated files", async () => {
  for (const summaryOnly of [false, true]) {
    const session = new ThreadSession("thread", "chat", "telegram", {
      rpc: {
        request: async () => {
          throw new Error("unexpected request");
        },
      },
      logger: new Logger("error"),
      workspace: ".",
      generatedImagesDirectory: ".",
      outboundDirectory: ".",
    });
    const deliveries: string[] = [];
    const drafts: string[] = [];
    const flushed = deferred<void>();
    const telegram = new TelegramResponder(
      {
        sendRichMessageDraft: async (_chat: number, _id: number, draft: unknown) => {
          drafts.push(JSON.stringify(draft));
          if (drafts.length === 2) flushed.resolve();
        },
      } as unknown as Api,
      { type: "private", id: 1, first_name: "User" },
      { destination: { kind: "chat" } },
      1,
      async () => "decline",
      new Logger("error"),
    ).createStream();
    const view = session
      .expectTurn({
        origin: "user",
        connector: "telegram",
        conversationKey: "chat",
        invocation: {},
        responder: undefined,
        stream: {
          ...silentStream,
          appendFinal: (delta) => telegram.appendFinal(delta),
          clearFinal: () => telegram.clearFinal?.(),
          setProgress: (progress) => telegram.setProgress(progress),
          complete: async (text) => {
            deliveries.push(text);
          },
        },
      })
      .claim("turn");
    const item: ThreadItem = {
      type: "agentMessage",
      id: "answer",
      phase: "final_answer",
      memoryCitation: null,
      questions: null,
      delivery: null,
      text: "sensitive",
      moderation: {
        moderated: true,
        promptWellbeingResults: null,
        display: summaryOnly
          ? { mode: "block", version: 1, reason: { kind: "cyber" } }
          : { mode: "hide", version: 1, replacement: { kind: "wellbeingPromptHelpline" } },
      },
    };
    const ids = { threadId: "thread", turnId: "turn" };
    session.handleNotification({
      method: "item/agentMessage/delta",
      params: { ...ids, itemId: item.id, delta: "partial" },
    });
    if (!summaryOnly)
      session.handleNotification({
        method: "item/completed",
        params: { ...ids, item, completedAtMs: 100 },
      });
    if (!summaryOnly) {
      await withTimeout(flushed.promise, 2000, "Telegram draft was not refreshed");
      expect(drafts[0]).toContain("partial");
      expect(drafts[1]).not.toContain("partial");
      expect(drafts[1]).not.toContain("sensitive");
    }
    view.generatedPaths.push("hidden.png");
    session.handleNotification({
      method: "turn/completed",
      params: {
        threadId: "thread",
        turn: {
          id: "turn",
          items: summaryOnly ? [item] : [],
          itemsView: "summary",
          status: "completed",
          rootTurnId: null,
          clientTurnId: null,
          error: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
      },
    });
    const result = await view.terminal.promise;
    expect(deliveries).toEqual(["Codex withheld this response."]);
    expect(result.attachments).toEqual([]);
    expect(result.unavailableAttachments).toEqual([]);
  }
});
