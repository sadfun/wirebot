import { describe, expect, mock, test } from "bun:test";
import type { AcpAgent } from "../src/acp/agent.js";
import type { Agents } from "../src/agents/registry.js";
import type { AgentSettings } from "../src/agents/settings.js";
import type { Schedules } from "../src/automations/schedules.js";
import type { Delegations } from "../src/conversation/delegation.js";
import type { Conversations } from "../src/conversation/service.js";
import type { Role } from "../src/core/access.js";
import { Bridge } from "../src/core/bridge.js";
import type { InboundMessage, SendOptions } from "../src/core/channel.js";
import type { Chats } from "../src/core/chats.js";
import { Questions } from "../src/core/questions.js";
import { SignIn } from "../src/core/sign-in.js";
import { BrowserAuth } from "../src/miniapp/browser-auth.js";
import { Logger } from "../src/shared/logger.js";

const logger = new Logger("error");

function setup(provider: string, command: string, isOwner = true, isPrivate = true) {
  const auth = new BrowserAuth(() => true);
  const issue = mock(auth.issue.bind(auth));
  auth.issue = issue;
  const sendText = mock(async (_text: string, _options?: SendOptions) => {});
  const agent = {
    id: "claude",
    name: "Claude",
    authStatus: async () => ({
      state: "authenticated",
      accounts: [{ label: "Claude Max", active: true }],
    }),
  } as unknown as AcpAgent;
  const agents = { list: () => [agent], get: () => agent } as unknown as Agents;
  const conversations = {
    arriving: () => ({ signal: new AbortController().signal, done: () => undefined }),
    agentOf: () => "claude",
    isReadOnly: () => false,
    modelChoice: async () => ({ agentName: "Claude", model: "Opus" }),
  } as unknown as Conversations;
  const role = mock((): Role | undefined => (isOwner ? "owner" : "member"));
  const openSettings = mock((): Promise<void> | undefined => undefined);
  const bridge = new Bridge({
    access: { role },
    conversations,
    agents,
    signIn: new SignIn({ agents, conversations, settings: {} as AgentSettings, logger }),
    schedules: {} as Schedules,
    delegations: {} as Delegations,
    questions: new Questions(),
    chats: { seen: async () => undefined, openSettings } as unknown as Chats,
    publicUrl: () => "https://wirebot.example",
    browserAuth: auth,
    logger,
  });
  const message: InboundMessage = {
    address: {
      channel: provider,
      key: `${provider}:dm`,
      isPrivate,
      isGuest: false,
      deliveryTarget: { provider, resource: "destination", id: "dm" },
    },
    sender: { id: "owner", displayName: "Owner", places: [] },
    text: `/${command}`,
    command: { name: command, args: "" },
    attachments: [],
    responder: {
      sendText,
      createStream: () => {
        throw new Error("unused");
      },
      ask: async () => undefined,
    },
  };
  return { bridge, message, issue, sendText, role, openSettings };
}

test("the bridge rechecks access before opening native settings", async () => {
  const { bridge, message, role, openSettings, sendText } = setup("slack", "config");
  role.mockReturnValueOnce(undefined);
  await bridge.received(message);
  expect(sendText).not.toHaveBeenCalled();
  // Losing personal access can still leave a workspace rule.
  const places = [{ kind: "workspace", id: "T1" }] as const;
  const sender = { ...message.sender, lookupPlaces: async () => places };
  role.mockReturnValueOnce(undefined).mockReturnValueOnce("member");
  await bridge.received({ ...message, sender });
  expect(role).toHaveBeenLastCalledWith("slack", sender.id, places);
  expect(openSettings).not.toHaveBeenCalled();
  openSettings.mockImplementationOnce(async () => undefined);
  await bridge.received(message);
  expect(openSettings).toHaveBeenCalledTimes(1);
  expect(sendText).toHaveBeenCalledTimes(1);
});

describe("Browser entry commands", () => {
  for (const provider of ["telegram", "slack", "discord"]) {
    test(`${provider} issues /web only for the owner in a private bot chat`, async () => {
      for (const [isOwner, isPrivate] of [
        [false, true],
        [true, false],
        [true, true],
      ]) {
        const s = setup(provider, "web", isOwner, isPrivate);
        await s.bridge.received(s.message);
        expect(s.issue.mock.calls.length).toBe(isOwner && isPrivate ? 1 : 0);
        if (isOwner && isPrivate)
          expect(s.sendText.mock.calls[0]?.[1]?.button?.url).toMatch(
            /^https:\/\/wirebot.example\/app#login=[A-Za-z0-9_-]{43}$/,
          );
      }
    });
  }
  test("Telegram config keeps a Mini App button; Slack and Discord config issue browser links", async () => {
    for (const provider of ["telegram", "slack", "discord"]) {
      const s = setup(provider, "config");
      await s.bridge.received(s.message);
      expect(s.sendText.mock.calls[0]?.[1]?.button?.kind).toBe(
        provider === "telegram" ? "webApp" : "url",
      );
    }
  });
});

test("status names the signed-in account only to the owner in a private chat", async () => {
  for (const [isOwner, privateChat] of [
    [false, true],
    [true, false],
    [true, true],
  ] as const) {
    const { bridge, message, sendText } = setup("telegram", "status", isOwner, privateChat);
    await bridge.received(message);
    const text = sendText.mock.calls[0]?.[0] ?? "";
    expect(text).toContain("This chat: Claude · Opus.");
    expect(text).toContain("Claude: signed in");
    expect(text.includes("Claude Max")).toBe(isOwner && privateChat);
  }
});
