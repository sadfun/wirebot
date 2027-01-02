import { describe, expect, mock, test } from "bun:test";
import type { AcpAgent } from "../src/acp/agent.js";
import type { Agents } from "../src/agents/registry.js";
import type { AgentSettings } from "../src/agents/settings.js";
import type { Schedules } from "../src/automations/schedules.js";
import type { Delegations } from "../src/conversation/delegation.js";
import type { Conversations } from "../src/conversation/service.js";
import { Bridge } from "../src/core/bridge.js";
import type { InboundMessage, Question, SendOptions } from "../src/core/channel.js";
import type { Chats } from "../src/core/chats.js";
import { Questions } from "../src/core/questions.js";
import { SignIn } from "../src/core/sign-in.js";
import { BrowserAuth } from "../src/miniapp/browser-auth.js";
import { Logger } from "../src/shared/logger.js";

const logger = new Logger("error");

function setup(
  provider: string,
  command: string,
  isOwner = true,
  isPrivate = true,
  hasWebApp = true,
) {
  const auth = new BrowserAuth(() => true);
  const issue = mock(auth.issue.bind(auth));
  auth.issue = issue;
  const sendText = mock(async (_text: string, _options?: SendOptions) => {});
  const ask = mock(async (_question: Question) => undefined);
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
  const settings = { read: async () => ({ fields: [], problems: [] }) } as unknown as AgentSettings;
  const bridge = new Bridge({
    conversations,
    agents,
    settings,
    isOwner: () => isOwner,
    signIn: new SignIn({ agents, conversations, settings, isOwner: () => isOwner, logger }),
    schedules: {} as Schedules,
    delegations: {} as Delegations,
    questions: new Questions(),
    chats: { seen: async () => undefined } as unknown as Chats,
    publicUrl: () => (hasWebApp ? "https://wirebot.example" : undefined),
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
    sender: { id: "owner", displayName: "Owner" },
    text: `/${command}`,
    command: { name: command, args: "" },
    attachments: [],
    responder: {
      sendText,
      createStream: () => {
        throw new Error("unused");
      },
      ask,
    },
  };
  const send = async () => await bridge.take(message.address.key, async () => message);
  return { send, issue, sendText, ask };
}

describe("Browser entry commands", () => {
  for (const provider of ["telegram", "slack", "discord"]) {
    test(`${provider} issues /web only for the owner in a private bot chat`, async () => {
      for (const [isOwner, isPrivate] of [
        [false, true],
        [true, false],
        [true, true],
      ]) {
        const s = setup(provider, "web", isOwner, isPrivate);
        await s.send();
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
      await s.send();
      expect(s.sendText.mock.calls[0]?.[1]?.button?.kind).toBe(
        provider === "telegram" ? "webApp" : "url",
      );
      expect(s.ask).not.toHaveBeenCalled();
    }
  });
  test("without a web app /config asks for the settings, the owner alone in a private bot chat", async () => {
    for (const provider of ["telegram", "slack", "discord"]) {
      for (const [isOwner, isPrivate] of [
        [false, true],
        [true, false],
        [true, true],
      ]) {
        const s = setup(provider, "config", isOwner, isPrivate, false);
        await s.send();
        expect(s.ask).toHaveBeenCalledTimes(isOwner && isPrivate ? 1 : 0);
        expect(s.sendText).toHaveBeenCalledTimes(isOwner && isPrivate ? 0 : 1);
      }
    }
  });
});

test("status names the signed-in account only to the owner in a private chat", async () => {
  for (const [isOwner, privateChat] of [
    [false, true],
    [true, false],
    [true, true],
  ] as const) {
    const { send, sendText } = setup("telegram", "status", isOwner, privateChat);
    await send();
    const text = sendText.mock.calls[0]?.[0] ?? "";
    expect(text).toContain("This chat: Claude · Opus.");
    expect(text).toContain("Claude: signed in");
    expect(text.includes("Claude Max")).toBe(isOwner && privateChat);
  }
});
