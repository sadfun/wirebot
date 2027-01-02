import { expect, test } from "bun:test";
import type { AcpAgent } from "../src/acp/agent.js";
import type { Conversations } from "../src/conversation/service.js";
import { Bridge, type BridgeOptions } from "../src/core/bridge.js";
import type { Arrival, InboundMessage, MessageResponder, Question } from "../src/core/channel.js";
import { Questions } from "../src/core/questions.js";
import { Logger } from "../src/shared/logger.js";

const chat = "slack:C1:1.1";

function setup() {
  /** What the agents got, and what a stop did. */
  const log: string[] = [];
  const onTheirWay = new Map<Arrival, AbortController>();
  const conversations = {
    sideWork: () => {
      const controller = new AbortController();
      const arrival: Arrival = {
        signal: controller.signal,
        done: () => void onTheirWay.delete(arrival),
      };
      onTheirWay.set(arrival, controller);
      return arrival;
    },
    stop: async (_chat: string, by: Arrival) => {
      for (const [arrival, controller] of onTheirWay) {
        if (arrival === by) break;
        controller.abort();
      }
      log.push("stopped");
      return true;
    },
    agentOf: () => "codex",
    send: async ({ text }: { readonly text: string }) => void log.push(text),
    words: async ({ text }: { readonly text: string }) => text,
  } as unknown as Conversations;
  const questions = new Questions();
  /** The sign-in that messages wait for, when there is one. */
  const waits: { signedIn?: Promise<boolean> } = {};
  const bridge = new Bridge({
    conversations,
    questions,
    isOwner: () => true,
    agents: { get: () => ({}) as AcpAgent },
    signIn: { takeCode: () => false, gate: async () => ({ ...waits }) },
    delegations: { stopAll: async () => false },
    chats: { seen: () => undefined },
    logger: new Logger("error"),
  } as unknown as BridgeOptions);
  const responder = { sendText: async () => undefined } as unknown as MessageResponder;
  const message = (text: string, sender = "U1"): InboundMessage => ({
    address: { channel: "slack", key: chat, isPrivate: false, isGuest: false },
    sender: { id: sender, displayName: sender },
    text,
    ...(text.startsWith("/") ? { command: { name: text.slice(1), args: "" } } : {}),
    attachments: [],
    responder,
  });
  /** A message whose files come only when told to. */
  const slow = (text: string, sender?: string) => {
    const files = Promise.withResolvers<void>();
    const isRead = { now: false };
    const read = async (): Promise<InboundMessage> => {
      await files.promise;
      isRead.now = true;
      return message(text, sender);
    };
    return { read, files, isRead };
  };
  return { bridge, questions, waits, log, message, slow };
}

test("messages reach the agent in the order they came, however long one takes to read", async () => {
  const { bridge, log, message, slow } = setup();
  const pdf = slow("the pdf");
  const taking = [
    bridge.take(chat, pdf.read),
    bridge.take(chat, async () => message("sum it up")),
    bridge.take(chat, async () => undefined),
    bridge.take("slack:C2:1.1", async () => message("another chat")),
  ];
  await taking[3];
  expect(log).toEqual(["another chat"]);
  pdf.files.resolve();
  await Promise.all(taking);
  expect(log).toEqual(["another chat", "the pdf", "sum it up"]);
});

test("where each keeps to their own turn, nobody waits for another's file", async () => {
  const { bridge, log, message, slow } = setup();
  const pdf = slow("Ann's pdf", "ann");
  const first = bridge.take(chat, pdf.read, { turn: "ann" });
  await bridge.take(chat, async () => message("Ben's word", "ben"), { turn: "ben" });
  const second = bridge.take(chat, async () => message("Ann's word", "ann"), { turn: "ann" });
  pdf.files.resolve();
  await Promise.all([first, second]);
  expect(log).toEqual(["Ben's word", "Ann's pdf", "Ann's word"]);
});

test("a stop takes back what came before it and is not read yet, and nothing that came after", async () => {
  const { bridge, log, message, slow } = setup();
  const pdf = slow("the pdf");
  const queued = slow("queued behind it");
  const taking = [bridge.take(chat, pdf.read), bridge.take(chat, queued.read)];
  const stop = slow("/stop");
  taking.push(bridge.take(chat, stop.read, { isUrgent: true }));
  taking.push(bridge.take(chat, async () => message("go on with this")));
  stop.files.resolve();
  await Promise.all(taking);
  expect(log).toEqual(["stopped", "go on with this"]);
  // Read all the same: a connector learns only then whose the message was.
  queued.files.resolve();
  await Bun.sleep(0);
  expect(queued.isRead.now).toBe(true);
});

test("a stop takes back a message that waits for a sign-in too", async () => {
  const { bridge, waits, log, message } = setup();
  const signingIn = Promise.withResolvers<boolean>();
  waits.signedIn = signingIn.promise;
  const taking = [bridge.take(chat, async () => message("delete the folder"))];
  await bridge.take(chat, async () => message("/stop"));
  taking.push(bridge.take(chat, async () => message("list the folder")));
  await Bun.sleep(0);
  delete waits.signedIn;
  signingIn.resolve(true);
  await Promise.all(taking);
  expect(log).toEqual(["stopped", "list the folder"]);
});

test("who brought a message hears that it could not be read, and the next goes on", async () => {
  const { bridge, log, message, slow } = setup();
  const broken = slow("broken");
  for (const isUrgent of [false, true]) {
    const taking = bridge.take(chat, broken.read, { isUrgent });
    const next = bridge.take(chat, async () => message("next"));
    broken.files.reject(new Error("no such file"));
    await expect(taking).rejects.toThrow("no such file");
    await next;
  }
  expect(log).toEqual(["next", "next"]);
});

test("a stop of Wirebot waits for the messages sent just before", async () => {
  const { bridge, log, slow } = setup();
  const pdf = slow("the pdf");
  void bridge.take(chat, pdf.read);
  const settling = bridge.settled();
  pdf.files.resolve();
  await settling;
  expect(log).toEqual(["the pdf"]);
});

test("a message answers the question that stood there when it came, and none asked since", async () => {
  const { bridge, questions, log, message, slow } = setup();
  const ask = async (person: string) => {
    const shown = Promise.withResolvers<void>();
    const responder = {
      ask: async (question: Question, signal: AbortSignal) => {
        question.shown?.();
        shown.resolve();
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
        return undefined;
      },
    } as unknown as MessageResponder;
    const asking = questions.asking(responder, chat, {
      provider: "slack",
      resource: "user",
      id: person,
    });
    const question: Question = { prompt: "Which?", options: [], written: "answer" };
    const answer = asking.ask(question, new AbortController().signal);
    await shown.promise;
    return { answer };
  };
  const pdf = slow("sent before it was asked");
  const taking = [bridge.take(chat, pdf.read)];
  const { answer } = await ask("U1");
  // To the bot without a mention, which a connector asks before it takes a message.
  expect(["U1", "U2"].map((person) => bridge.awaits(chat, person))).toEqual([true, false]);
  taking.push(bridge.take(chat, async () => message("somebody else's", "U2")));
  taking.push(bridge.take(chat, async () => message("the answer")));
  pdf.files.resolve();
  expect(await answer).toEqual({ written: "the answer" });
  await Promise.all(taking);
  expect(log).toEqual(["sent before it was asked", "somebody else's"]);
  expect(bridge.awaits(chat, "U1")).toBe(false);
});
