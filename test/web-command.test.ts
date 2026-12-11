import { describe, expect, mock, test } from "bun:test";
import type { ScheduledRunsEngine } from "../src/automations/engine.js";
import type { CodexService } from "../src/codex/service.js";
import { CodexBridge } from "../src/core/bridge.js";
import type { InboundMessage, SendOptions } from "../src/core/channel.js";
import { BrowserAuth } from "../src/miniapp/browser-auth.js";
import { Logger } from "../src/shared/logger.js";

function setup(provider: string, command: string, admin = true, isPrivate = true) {
  const auth = new BrowserAuth(() => true);
  const issue = mock(auth.issue.bind(auth));
  auth.issue = issue;
  const sendText = mock(async (_text: string, _options?: SendOptions) => {});
  const reminder = mock(async () => "Security reminder");
  const bridge = new CodexBridge(
    {
      onLoginCompleted: () => () => {},
      account: async () => ({
        account: { type: "chatgpt", planType: "plus", workspaceName: null },
        userId: "user",
      }),
      securityReminder: reminder,
    } as unknown as CodexService,
    "https://wirebot.example",
    new Logger("error"),
    {
      status: () => ({
        state: "ready",
        lastError: null,
        restartRequired: false,
        lastAppliedAt: null,
        configPath: null,
      }),
      reload: async () => {},
      restart: async () => {},
    },
    {} as ScheduledRunsEngine,
    auth,
  );
  const message: InboundMessage = {
    id: "msg",
    address: {
      channel: provider,
      key: `${provider}:dm`,
      isPrivate,
      isGuest: false,
      deliveryTarget: { provider, resource: "destination", id: "dm" },
    },
    sender: { id: "admin", displayName: "Admin" },
    text: `/${command}`,
    command: { name: command, args: "" },
    attachments: [],
    isAdmin: admin,
    responder: {
      sendText,
      createStream: () => {
        throw new Error("unused");
      },
      askChoice: async () => "decline",
    },
  };
  return { bridge, message, issue, sendText, reminder };
}

describe("Browser entry commands", () => {
  for (const provider of ["telegram", "slack", "discord"]) {
    test(`${provider} issues /web only for an admin in a private bot chat`, async () => {
      for (const [admin, isPrivate] of [
        [false, true],
        [true, false],
        [true, true],
      ]) {
        const s = setup(provider, "web", admin, isPrivate);
        await s.bridge.handleMessage(s.message);
        expect(s.issue.mock.calls.length).toBe(admin && isPrivate ? 1 : 0);
        if (admin && isPrivate)
          expect(s.sendText.mock.calls[0]?.[1]?.button?.url).toMatch(
            /^https:\/\/wirebot.example\/app#login=[A-Za-z0-9_-]{43}$/,
          );
      }
    });
  }
  test("Telegram config keeps a Mini App button; Slack and Discord config issue browser links", async () => {
    for (const provider of ["telegram", "slack", "discord"]) {
      const s = setup(provider, "config");
      await s.bridge.handleMessage(s.message);
      expect(s.sendText.mock.calls[0]?.[1]?.button?.kind).toBe(
        provider === "telegram" ? "webApp" : "url",
      );
    }
  });
});

test("only private admin status requests fetch account security reminders", async () => {
  for (const [admin, privateChat] of [
    [false, true],
    [true, false],
    [true, true],
  ] as const) {
    const { bridge, message, reminder, sendText } = setup("telegram", "status", admin, privateChat);
    await bridge.handleMessage(message);
    expect(reminder.mock.calls.length).toBe(admin && privateChat ? 1 : 0);
    expect(sendText.mock.calls[0]?.[0].includes("Security reminder")).toBe(admin && privateChat);
  }
});
