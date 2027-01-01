import { describe, expect, mock, test } from "bun:test";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import type { AcpAgent } from "../src/acp/agent.js";
import type { Agents } from "../src/agents/registry.js";
import type { AgentSettings } from "../src/agents/settings.js";
import type { Schedules } from "../src/automations/schedules.js";
import type { Delegations } from "../src/conversation/delegation.js";
import type { Conversations } from "../src/conversation/service.js";
import { Access } from "../src/core/access.js";
import { Bridge } from "../src/core/bridge.js";
import type { InboundMessage, MessageResponder, SendOptions } from "../src/core/channel.js";
import type { Chats } from "../src/core/chats.js";
import { ownerCommands, ownerOnlyText, privateChatOnlyText } from "../src/core/commands.js";
import { Questions } from "../src/core/questions.js";
import type { WirebotSettingsStore } from "../src/core/settings-store.js";
import { SignIn } from "../src/core/sign-in.js";
import { BrowserAuth } from "../src/miniapp/browser-auth.js";
import { Logger } from "../src/shared/logger.js";
import type { Database } from "../src/storage/database.js";

const messengers = ["telegram", "slack", "discord"] as const;
type Messenger = (typeof messengers)[number];

const logger = new Logger("error");
const link = /^https:\/\/wirebot\.example\/app#login=[A-Za-z0-9_-]{43}$/;

interface Situation {
  readonly sender?: string;
  readonly isPrivate?: boolean;
  /** The messenger can say something to the person alone; by default all but Telegram can. */
  readonly tellsAlone?: boolean;
  readonly owner?: string | undefined;
  readonly publicUrl?: string | undefined;
  readonly signedIn?: boolean;
  /** What the provider's sign-in runs; without it there is no way to sign in from a chat. */
  readonly signInScript?: string;
}

/** A Wirebot with one provider, where "owner" is the owner unless told otherwise. */
function setup(messenger: Messenger, situation: Situation = {}) {
  const { sender = "owner", isPrivate = true, signedIn = true, signInScript } = situation;
  const { tellsAlone = messenger !== "telegram" } = situation;
  const owner = "owner" in situation ? situation.owner : "owner";
  const publicUrl = "publicUrl" in situation ? situation.publicUrl : "https://wirebot.example";
  // The rules are in the settings, which nothing here asks for.
  const access = new Access(
    {} as Database,
    {} as WirebotSettingsStore,
    new Map([[messenger, { owner, letIn: [] }]]),
  );
  const browserAuth = new BrowserAuth((person) => access.isOwner(person));
  const sendText = mock(async (_text: string, _options?: SendOptions) => {});
  const tellAlone = mock(async (_text: string, _options?: SendOptions) => {});
  const status = async () =>
    signedIn
      ? { state: "authenticated", accounts: [{ label: "owner@example.com", active: true }] }
      : { state: "unauthenticated" };
  const logout = mock(async () => {});
  const authMethods =
    signInScript === undefined ? [] : [{ type: "terminal", methodId: "page", name: "Page" }];
  const initialize = mock(async () => ({ authMethods }));
  const agent = {
    id: "claude",
    name: "Claude",
    authStatus: status,
    knownAuthStatus: status,
    initialize,
    logout,
    command: { command: "sh", args: ["-c", signInScript], cwd: tmpdir(), env: process.env },
    stopped: new AbortController().signal,
    signedIn: async () => ({ state: "authenticated" }),
  } as unknown as AcpAgent;
  const agents = {
    list: () => [agent],
    get: () => agent,
    lookup: () => agent,
    accountChanged: async () => undefined,
  } as unknown as Agents;
  const restartAgents = mock(async () => {});
  const send = mock(async () => {});
  const conversations = {
    arriving: () => ({ signal: new AbortController().signal, done: () => undefined }),
    agentOf: () => "claude",
    isReadOnly: () => false,
    modelChoice: async () => ({ agentName: "Claude", model: "Opus" }),
    commands: async () => [],
    restartAgents,
    send,
  } as unknown as Conversations;
  const bridge = new Bridge({
    conversations,
    agents,
    signIn: new SignIn({ agents, conversations, settings: {} as AgentSettings, access, logger }),
    schedules: {} as Schedules,
    delegations: {} as Delegations,
    questions: new Questions(),
    chats: { seen: () => undefined } as unknown as Chats,
    access,
    publicUrl: () => publicUrl,
    browserAuth,
    logger,
  });
  const responder: MessageResponder = {
    sendText,
    tellAlone: tellsAlone ? tellAlone : undefined,
    createStream: () => {
      throw new Error("Nothing is streamed here.");
    },
    ask: async () => undefined,
  };
  const message: InboundMessage = {
    address: {
      channel: messenger,
      key: `${messenger}:chat`,
      isPrivate,
      isGuest: false,
      deliveryTarget: { provider: messenger, resource: "destination", id: "chat" },
    },
    sender: { id: sender, displayName: "Ann" },
    text: "Hello",
    attachments: [],
    responder,
  };
  return {
    browserAuth,
    bridge,
    message,
    /** What the chat said to a message, or to a command by its name. */
    hears: async (command?: string, args = ""): Promise<readonly string[]> => {
      await bridge.received(
        command === undefined
          ? message
          : { ...message, text: `/${command}`, command: { name: command, args } },
      );
      return sendText.mock.calls.map(([text]) => text);
    },
    sendText,
    tellAlone,
    /** What only the owner's commands do. */
    done: () =>
      [logout, restartAgents, initialize, tellAlone].filter((work) => work.mock.calls.length > 0)
        .length,
    sent: () => send.mock.calls.length,
  };
}

describe.each(messengers)("In %s, the owner's commands", (messenger) => {
  test("are refused for everyone else, in a direct chat and with others", async () => {
    for (const command of ownerCommands) {
      for (const isPrivate of [true, false]) {
        const wirebot = setup(messenger, { sender: "colleague", isPrivate });
        expect(await wirebot.hears(command)).toEqual([ownerOnlyText]);
        expect(wirebot.done()).toBe(0);
      }
    }
  });

  test("work for the owner in a direct chat alone", async () => {
    for (const command of ownerCommands) {
      const among = setup(messenger, { isPrivate: false });
      expect(await among.hears(command)).toEqual([privateChatOnlyText]);
      expect(among.done()).toBe(0);
    }
    const restarting = setup(messenger);
    expect((await restarting.hears("restart")).at(-1)).toBe("✅ The providers restarted.");
    expect(restarting.done()).toBe(1);
    const leaving = setup(messenger);
    expect((await leaving.hears("logout"))[0]).toStartWith("Signed out of Claude.");
    expect(leaving.done()).toBe(1);
    const entering = setup(messenger, { signedIn: false });
    await entering.hears("login");
    expect(entering.done()).toBe(1);
  });

  test("say how to become the owner where nobody is", async () => {
    for (const command of ownerCommands) {
      const wirebot = setup(messenger, { owner: undefined, sender: "U123" });
      const [text] = await wirebot.hears(command);
      expect(text).toContain(`set ${messenger.toUpperCase()}_OWNER_ID=U123 in Wirebot's .env`);
      expect(wirebot.done()).toBe(0);
    }
  });

  test("are in the help of the owner alone", async () => {
    const [own = ""] = await setup(messenger).hears("help");
    const [others = ""] = await setup(messenger, { sender: "colleague" }).hears("help");
    for (const command of ownerCommands) {
      expect(own).toMatch(new RegExp(`[/ ]${command} — `));
      expect(others).not.toMatch(new RegExp(`[/ ]${command} — `));
    }
    expect(others).toMatch(/[/ ]stop — /);
  });
});

describe("A link that signs a browser in", () => {
  test("is for the owner's eyes alone, where no agent reads it", async () => {
    for (const messenger of ["slack", "discord"] as const) {
      for (const command of ["web", "config"]) {
        const wirebot = setup(messenger);
        expect(await wirebot.hears(command)).toEqual([]);
        const url = wirebot.tellAlone.mock.calls[0]?.[1]?.button?.url ?? "";
        expect(url).toMatch(link);
        const session = wirebot.browserAuth.exchange(url.split("#login=")[1] ?? "");
        expect(wirebot.browserAuth.authenticate(session).owner).toEqual({
          provider: messenger,
          resource: "user",
          id: "owner",
        });
      }
    }
  });

  test("is not given where a message is all there is, which agents read", async () => {
    for (const [messenger, where] of [
      ["telegram", "the Settings button beside the message field"],
      ["slack", "/wirebot web from the menu"],
      ["discord", "/web from the menu"],
    ] as const) {
      for (const command of ["web", "config"]) {
        const wirebot = setup(messenger, { tellsAlone: false });
        const [text = ""] = await wirebot.hears(command);
        expect(text).toContain(where);
        expect(JSON.stringify(wirebot.sendText.mock.calls)).not.toContain("login=");
        expect(wirebot.done()).toBe(0);
      }
    }
  });

  test("needs an address of the web app", async () => {
    for (const messenger of messengers) {
      for (const command of ["web", "config"]) {
        const wirebot = setup(messenger, { publicUrl: undefined });
        expect((await wirebot.hears(command))[0]).toContain("no public address right now");
        expect(wirebot.done()).toBe(0);
      }
    }
  });
});

describe("The account that everyone shares", () => {
  test("is named to the owner in a direct chat alone", async () => {
    for (const [sender, isPrivate] of [
      ["colleague", true],
      ["owner", false],
      ["owner", true],
    ] as const) {
      for (const command of ["status", "start"]) {
        const [text = ""] = await setup("telegram", { sender, isPrivate }).hears(command);
        expect(text).toContain("Claude: signed in");
        expect(text.includes("owner@example.com")).toBe(sender === "owner" && isPrivate);
      }
    }
  });

  test("is not signed in to by a message of anyone else's, nor of the owner's among others", async () => {
    for (const [sender, isPrivate] of [
      ["colleague", true],
      ["colleague", false],
      ["owner", false],
    ] as const) {
      const wirebot = setup("slack", { sender, isPrivate, signedIn: false });
      const [text = ""] = await wirebot.hears();
      expect(text).toContain("Wirebot's owner can sign it in with /wirebot login claude");
      expect(wirebot.done()).toBe(0);
      expect(wirebot.sent()).toBe(0);
    }
  });

  test("takes a sign-in's code from the owner, who began it, and from nobody beside them", async () => {
    const { bridge, message, sendText } = setup("slack", {
      signedIn: false,
      signInScript: `echo 'https://sign.example/in '; read code; [ "$code" = right ]`,
    });
    const login = { ...message, text: "/login", command: { name: "login", args: "" } };
    const signingIn = bridge.received(login);
    while (sendText.mock.calls.length === 0) await sleep(5);
    expect(sendText.mock.calls[0]?.[1]?.button?.url).toBe("https://sign.example/in");

    const colleague = { id: "colleague", displayName: "Bob" };
    await bridge.received({ ...message, sender: colleague, text: "wrong" });
    await bridge.received({ ...message, text: "right" });
    await signingIn;
    expect(sendText.mock.calls.at(-1)?.[0]).toBe("✅ Claude is signed in.");
  });
});
