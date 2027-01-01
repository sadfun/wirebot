import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SocketModeClient } from "@slack/socket-mode";
import type { SettingsSnapshot } from "../src/agents/settings.js";
import type { SettingsAccess } from "../src/channels/config-fields.js";
import { Journal } from "../src/channels/journal.js";
import { SlackChannel } from "../src/channels/slack/channel.js";
import { Access, ownWorkspace, type RuleKind, type Subject } from "../src/core/access.js";
import type { InboundMessage, ProviderReference } from "../src/core/channel.js";
import { notLetInText, ownerOnlyText } from "../src/core/commands.js";
import { WirebotSettingsStore } from "../src/core/settings-store.js";
import { Logger } from "../src/shared/logger.js";
import type { Database } from "../src/storage/database.js";
import { openStorage } from "../src/storage/schema.js";

const team = "T0000001";
const bot = { id: "U0000BOT", bot_id: "B0000BOT" };
const people = {
  owner: person("U000OWNER", "Olga Owner", { profile: { title: "CEO", image_72: "https://a/o" } }),
  member: person("U00MEMBER", "Anna Smith", { name: "asmith", profile: { display_name: "Annie" } }),
  other: person("U000OTHER", "Dana Andersen"),
  guest: person("U000GUEST", "Gus Guest", { is_restricted: true }),
  channelGuest: person("U0CHGUEST", "Cher Guest", { is_ultra_restricted: true }),
  outsider: person("U0OUTSIDE", "Ann Outsider", { team_id: "T0000002", is_stranger: true }),
  app: person("U00000APP", "Anna App", { is_bot: true }),
  gone: person("U0000GONE", "Anna Gone", { deleted: true }),
  slackbot: person("USLACKBOT", "Slackbot"),
};
const channels = [
  { id: "C0GENERAL", name: "general", num_members: 42, is_member: false, is_private: false },
  { id: "C00000OPS", name: "ops", num_members: 1, is_member: true, is_private: false },
  { id: "G0PRIVATE", name: "team-secret", num_members: 3, is_member: true, is_private: true },
];
const ops = "C00000OPS";
const general = "C0GENERAL";
const secret = "G0PRIVATE";
const dm = "D00000001";
/** Who is in the channels where the bot is. */
const inChannels = [people.owner.id, bot.id, people.guest.id, people.app.id, people.member.id];

interface Call {
  readonly method: string;
  readonly arguments: Readonly<Record<string, string>>;
}

/** Slack's Web API, its files and its response URLs, as far as the connector calls them. */
class FakeSlack {
  public readonly calls: Call[] = [];
  /** What is answered instead, by method: taken one after another. */
  public readonly instead = new Map<string, Response[]>();

  public async answer(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.host === "files.slack.com") return new Response(`bytes of ${url.pathname}`);
    const method = url.host === "slack.com" ? url.pathname.replace("/api/", "") : url.href;
    const body = String(init?.body ?? "");
    const values =
      method === url.href ? JSON.parse(body) : Object.fromEntries(new URLSearchParams(body));
    this.calls.push({ method, arguments: values });
    const instead = this.instead.get(method)?.shift();
    if (instead !== undefined) return instead;
    return Response.json({ ok: true, ...this.result(method, values) });
  }

  public to(method: string): readonly Call["arguments"][] {
    return this.calls.filter((call) => call.method === method).map((call) => call.arguments);
  }

  private result(method: string, values: Call["arguments"]): object {
    switch (method) {
      case "auth.test":
        return { user_id: bot.id, bot_id: bot.bot_id, team_id: team, team: "Acme" };
      case "users.info": {
        const user = Object.values(people).find(({ id }) => id === values.user);
        return user === undefined ? { ok: false, error: "user_not_found" } : { user };
      }
      case "conversations.info": {
        const channel = channels.find(({ id }) => id === values.channel);
        return channel === undefined ? { ok: false, error: "channel_not_found" } : { channel };
      }
      case "users.list":
        return page("members", Object.values(people), values.cursor);
      case "conversations.list":
        return page("channels", channels, values.cursor);
      case "conversations.members":
        return page("members", inChannels, values.cursor);
      case "chat.postMessage":
        return { ts: `${this.calls.length}.000001` };
      default:
        return {};
    }
  }
}

/** Two at a time. */
function page(name: string, items: readonly unknown[], cursor = "0"): object {
  const end = Number(cursor) + 2;
  return {
    [name]: items.slice(Number(cursor), end),
    response_metadata: { next_cursor: end < items.length ? String(end) : "" },
  };
}

function person(id: string, realName: string, rest: object = {}) {
  const name = realName.toLowerCase().replace(" ", ".");
  return { id, team_id: team, name, real_name: realName, ...rest };
}

function trouble(): Response {
  return Response.json({ ok: false, error: "internal_error" });
}

const logger = new Logger("error");
const snapshot = {
  fields: [
    {
      key: "agent",
      label: "Agent",
      value: "Claude",
      selected: "claude",
      choices: [
        { value: "claude", label: "Claude" },
        { value: "codex", label: "Codex" },
      ],
    },
  ],
  problems: [],
} as unknown as SettingsSnapshot;

let folder: string;
let storage: Database;
let slack: FakeSlack;
let access: Access;
let channel: SlackChannel;
let journal: Journal;
let socket: SocketModeClient;
let received: InboundMessage[];
let chosen: [string, string | undefined][];
let restore: (() => void)[];

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "wirebot-slack-"));
  storage = openStorage(join(folder, "data"), logger);
  slack = new FakeSlack();
  received = [];
  chosen = [];
  const fetching = spyOn(globalThis, "fetch").mockImplementation(
    (async (input: string | URL | Request, init?: RequestInit) =>
      await slack.answer(input, init)) as typeof fetch,
  );
  const starting = spyOn(SocketModeClient.prototype, "start").mockImplementation(async function (
    this: SocketModeClient,
  ) {
    socket = this;
    return { ok: true };
  });
  const warnings = spyOn(console, "error").mockImplementation(() => undefined);
  restore = [fetching, starting, warnings].map((spy) => () => spy.mockRestore());
});

afterEach(async () => {
  setSystemTime();
  await channel?.stop();
  for (const undo of restore) undo();
  storage.close();
  rmSync(folder, { recursive: true });
});

/** A started connector, whose inbox keeps what comes. */
async function start(
  letIn: readonly Subject[] = [],
  owner: string | undefined = people.owner.id,
  chatSettings?: SettingsAccess,
): Promise<void> {
  const settings = new WirebotSettingsStore(storage);
  access = new Access(storage, settings, new Map([["slack", { owner, letIn: [] }]]));
  access.letIn(
    "slack",
    letIn.map((subject) => ({ ...subject, name: subject.id })),
  );
  journal = new Journal(join(folder, "events.jsonl"), logger);
  channel = new SlackChannel(
    {
      botToken: "xoxb-test",
      appToken: "xapp-test",
      access: { owner, letIn: [], namesOwner: true },
    },
    access.for("slack"),
    join(folder, "attachments"),
    journal,
    logger,
    chatSettings,
  );
  await channel.start(
    {
      arriving: () => ({ signal: new AbortController().signal, done: () => undefined }),
      received: async (message) => void received.push(message),
      suggest: async () => [],
    },
    new AbortController().signal,
  );
}

const chatSettings: SettingsAccess = {
  read: async () => snapshot,
  set: async (key, value) => void chosen.push([key, value]),
};

let envelopes = 0;
/** Have Slack send an envelope, and wait until the connector is done with it. */
async function send(type: string, body: object): Promise<void> {
  envelopes += 1;
  let acknowledged = false;
  const ack = async () => {
    acknowledged = true;
  };
  socket.emit("slack_event", { ack, envelope_id: `${envelopes}`, type, body });
  expect(acknowledged).toBe(true);
  await quiet();
}

/** Wait until nothing has come of an envelope for a while: the fake answers at once. */
async function quiet(): Promise<void> {
  const soFar = () => slack.calls.length + received.length;
  for (let before = -1; before !== soFar(); ) {
    before = soFar();
    await Bun.sleep(20);
  }
}

async function event(event: object): Promise<void> {
  await send("events_api", { type: "event_callback", event_id: `Ev${envelopes}`, event });
}

let clock = 0;
function ts(): string {
  clock += 1;
  return `17000000${String(clock).padStart(2, "0")}.000100`;
}

/** A person writes to the bot: with a mention, where it needs one. */
async function write(user: string, place = dm, rest: object = {}): Promise<void> {
  const isDirect = place.startsWith("D");
  await event({
    type: "message",
    channel: place,
    channel_type: isDirect ? "im" : "channel",
    user,
    ts: ts(),
    text: isDirect ? "hello" : `<@${bot.id}> hello`,
    ...rest,
  });
}

const responseUrl = "https://hooks.slack.com/commands/T/1/secret";

async function command(user: string, text: string, place = dm, rest: object = {}): Promise<void> {
  await send("slash_commands", {
    command: "/wirebot",
    text,
    user_id: user,
    channel_id: place,
    response_url: responseUrl,
    trigger_id: "1.2.secret",
    ...rest,
  });
}

interface Button {
  readonly action_id: string;
  readonly value?: string;
  readonly url?: string;
}

async function press(user: string, button: Button, place = dm, rest: object = {}): Promise<void> {
  await send("interactive", {
    type: "block_actions",
    user: { id: user },
    channel: { id: place },
    container: { type: "message", message_ts: "5.000001", channel_id: place },
    message: { ts: "5.000001", text: "A message" },
    trigger_id: "1.2.secret",
    response_url: "https://hooks.slack.com/actions/T/1/secret",
    actions: [{ type: "button", text: { type: "plain_text", text: "Press" }, ...button }],
    ...rest,
  });
}

const stopButton = { action_id: "wirebot_cmd_stop", value: "tx:stop:" };

function user(id: string): ProviderReference {
  return { provider: "slack", resource: "user", id };
}

function target(place: string): ProviderReference {
  const named = channel.named(place);
  if (named === undefined) throw new Error("No such place");
  return named.target;
}

function rule(kind: RuleKind, id: string): Subject {
  return { kind, id };
}

/** Who wrote each message that reached the core, and clear them. */
function senders(): readonly string[] {
  return received.splice(0).map(({ sender }) => sender.id);
}

/** What was said to one person alone, by the API. */
function ephemeral(): readonly Readonly<{ user?: string; text?: string }>[] {
  return slack.to("chat.postEphemeral");
}

async function journaled(): Promise<readonly { to_wirebot: boolean; event: object }[]> {
  await journal.settled();
  return readFileSync(join(folder, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

describe("Who is let in", () => {
  test("the owner alone, until they let others in", async () => {
    await start();
    for (const { id } of Object.values(people)) {
      await write(id);
      await write(id, ops);
    }
    expect(senders()).toEqual([people.owner.id, people.owner.id]);
    expect(slack.to("chat.postMessage")).toEqual([]);
  });

  test("a person, wherever they write", async () => {
    await start([rule("person", people.guest.id), rule("person", people.outsider.id)]);
    for (const { id } of [people.guest, people.outsider, people.member]) {
      await write(id);
      await write(id, ops);
    }
    const { guest, outsider } = people;
    expect(senders()).toEqual([guest.id, guest.id, outsider.id, outsider.id]);
  });

  test("everyone of the workspace who writes in a channel, its guests too, and only there", async () => {
    // A direct chat is no channel, whatever a rule calls it.
    await start([rule("channel", ops), rule("channel", dm)]);
    for (const { id } of Object.values(people)) {
      await write(id, ops);
      await write(id, ops, { thread_ts: "1.000100" });
      await write(id, general);
      await write(id);
    }
    const { owner, member, other, guest, channelGuest } = people;
    const all = received.map(({ address, sender }) => [sender.id, address.key.split(":")[1]]);
    expect(all).toEqual([
      [owner.id, ops],
      [owner.id, ops],
      [owner.id, general],
      [owner.id, dm],
      ...[member, other, guest, channelGuest].flatMap(({ id }) => [
        [id, ops],
        [id, ops],
      ]),
    ]);
  });

  test("the whole workspace: its full members, in direct chats too", async () => {
    await start([rule("workspace", ownWorkspace)]);
    for (const { id } of Object.values(people)) {
      await write(id);
      await write(id, ops);
    }
    const { owner, member, other } = people;
    expect(senders()).toEqual([owner, member, other].flatMap(({ id }) => [id, id]));
  });

  test("the workspace by its own id, and by no other's", async () => {
    await start([rule("workspace", "T0000002")]);
    await write(people.member.id);
    expect(senders()).toEqual([]);
    access.letIn("slack", [{ kind: "workspace", id: team, name: "Acme" }]);
    await write(people.member.id);
    expect(senders()).toEqual([people.member.id]);
  });

  test("a message of an app's is nobody's", async () => {
    await start([rule("channel", ops)]);
    await write(people.member.id, ops, { bot_id: "B00000001" });
    expect(senders()).toEqual([]);
    expect(ephemeral()).toEqual([]);
  });

  test("whoever is shut out is refused from their next message on", async () => {
    await start([rule("person", people.member.id)]);
    await write(people.member.id);
    access.shutOut("slack", rule("person", people.member.id));
    await write(people.member.id);
    expect(senders()).toEqual([people.member.id]);
    expect(ephemeral()).toHaveLength(1);
  });

  test("a mention that comes without its message is asked about too", async () => {
    await start([rule("channel", ops)]);
    for (const { id } of [people.member, people.outsider]) {
      await event({
        type: "app_mention",
        channel: ops,
        user: id,
        ts: ts(),
        text: `<@${bot.id}> hi`,
      });
    }
    await Bun.sleep(2_050);
    expect(senders()).toEqual([people.member.id]);
  });

  test("while Slack cannot say who someone is, nobody but those named, and the rest are to try again", async () => {
    await start([rule("channel", ops), rule("person", people.other.id)]);
    const { member, other } = people;
    const text = expect.stringContaining("Try again");
    slack.instead.set("users.info", [trouble(), trouble(), trouble(), trouble()]);
    await write(member.id, ops);
    await press(member.id, stopButton, ops);
    await command(member.id, "status", ops);
    await write(other.id, ops);
    expect(senders()).toEqual([other.id]);
    expect(ephemeral()).toMatchObject([
      { channel: ops, user: member.id, text },
      { channel: ops, user: member.id, text },
    ]);
    expect(slack.to(responseUrl)).toMatchObject([{ response_type: "ephemeral", text }]);
    expect(access.newcomers("slack", "")).toEqual([]);
    await write(member.id, ops);
    expect(senders()).toEqual([member.id]);
  });

  test("a person is asked about once in a while, not at every message", async () => {
    await start([rule("channel", ops)]);
    await Promise.all([write(people.member.id, ops), write(people.member.id, ops)]);
    await write(people.member.id, ops);
    expect(senders()).toHaveLength(3);
    expect(slack.to("users.info")).toHaveLength(1);
  });

  test("someone deactivated in Slack is let in no more, within minutes", async () => {
    await start([rule("channel", ops)]);
    await write(people.member.id, ops);
    const gone = { ...people.member, deleted: true };
    slack.instead.set("users.info", [Response.json({ ok: true, user: gone })]);
    setSystemTime(new Date(Date.now() + 11 * 60_000));
    await write(people.member.id, ops);
    expect(senders()).toEqual([people.member.id]);
  });

  test("a rule goes on with a channel whose id Slack changed", async () => {
    await start([rule("channel", ops)]);
    await event({ type: "channel_id_changed", old_channel_id: ops, new_channel_id: general });
    await write(people.member.id, ops);
    await write(people.member.id, general);
    expect(received.map(({ address }) => address.key.split(":")[1])).toEqual([general]);
  });
});

describe("Every way in", () => {
  const { member } = people;
  const ways = {
    "a message": async () => await write(member.id, ops),
    "a command": async () => await command(member.id, "help", ops),
    "a button": async () => await press(member.id, stopButton, ops),
  };
  for (const [name, come] of Object.entries(ways)) {
    test(`${name} counts from whoever is let in, and from nobody else`, async () => {
      await start();
      await come();
      expect(senders()).toEqual([]);
      access.letIn("slack", [{ kind: "channel", id: ops, name: "#ops" }]);
      await come();
      expect(senders()).toEqual([member.id]);
    });
  }

  test("a question takes an answer only while its person is let in", async () => {
    await start([rule("person", member.id)]);
    const asking = channel.responder(target(dm), user(member.id)).ask({
      prompt: "Which?",
      options: [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
      ],
    });
    await quiet();
    const [question] = slack.to("chat.postMessage");
    const buttons = JSON.parse(question?.blocks ?? "[]").at(-1).elements as Button[];
    access.shutOut("slack", rule("person", member.id));
    await press(member.id, buttons[0] as Button);
    access.letIn("slack", [{ kind: "person", id: member.id, name: "Anna" }]);
    await press(member.id, buttons[1] as Button);
    expect(await asking).toEqual(["b"]);
  });
});

describe("Work that goes on by itself", () => {
  const { member, guest, other } = people;
  const may = async ({ id }: { id: string }, place: string) =>
    await channel.admits(user(id), target(place));

  test("goes on for whoever may still write in its chat", async () => {
    await start([rule("channel", ops), rule("person", other.id)]);
    expect(await may(people.owner, dm)).toBe(true);
    expect(await may(other, dm)).toBe(true);
    expect(await may(guest, ops)).toBe(true);
    // A guest out of a public channel cannot come back by themselves, as a member can.
    expect(await may(people.channelGuest, ops)).toBe(false);
    expect(await may(guest, general)).toBe(false);
    expect(await may(guest, dm)).toBe(false);
    expect(await may(people.outsider, ops)).toBe(false);
    expect(await may({ id: "U0UNKNOWN" }, ops)).toBe(false);
    const elsewhere = { ...target(ops), provider: "discord" };
    expect(await channel.admits(user(people.owner.id), elsewhere)).toBe(false);
    expect(
      await channel.admits({ ...user(people.owner.id), provider: "discord" }, target(ops)),
    ).toBe(false);
  });

  test("goes on by a private channel's rule only for who is still in the channel", async () => {
    await start([rule("channel", secret)]);
    expect(await may(member, secret)).toBe(true);
    expect(await may(guest, secret)).toBe(true);
    expect(await may(other, secret)).toBe(false);
    expect(slack.to("conversations.members").slice(0, 3)).toMatchObject([
      { channel: secret },
      { channel: secret, cursor: "2" },
      { channel: secret, cursor: "4" },
    ]);
    // Whoever writes there now is in it.
    const asked = slack.calls.length;
    await write(other.id, secret);
    expect(senders()).toEqual([other.id]);
    expect(slack.calls.slice(asked).map(({ method }) => method)).not.toContain(
      "conversations.members",
    );
  });

  test("goes on without a look at who is in a channel where that decides nothing", async () => {
    await start([rule("channel", ops), rule("workspace", team), rule("person", guest.id)]);
    for (const place of [ops, secret, "G0000MPIM", dm]) expect(await may(other, place)).toBe(true);
    expect(await may(guest, secret)).toBe(true);
    access.shutOut("slack", rule("workspace", team));
    expect(await may(other, ops)).toBe(true);
    expect(slack.to("conversations.members")).toEqual([]);
  });

  test("goes by the rule alone where the app may not ask, and ends where the bot is no more", async () => {
    const mpim = "G0000MPIM";
    await start([rule("channel", mpim), rule("channel", secret)]);
    const refused = (error: string) => Response.json({ ok: false, error });
    slack.instead.set("conversations.info", [refused("missing_scope")]);
    expect(await may(member, mpim)).toBe(true);
    expect(await may(member, mpim)).toBe(false);
    slack.instead.set("conversations.members", [
      refused("missing_scope"),
      refused("channel_not_found"),
    ]);
    expect(await may(other, secret)).toBe(true);
    expect(await may(member, secret)).toBe(false);
  });

  test("waits while Slack cannot say", async () => {
    await start([rule("channel", ops), rule("channel", secret)]);
    for (const method of ["users.info", "conversations.info", "conversations.members"]) {
      slack.instead.set(method, [trouble()]);
      await expect(may(member, secret)).rejects.toThrow();
    }
    const busy = new Response("", { status: 429, headers: { "retry-after": "60" } });
    slack.instead.set("conversations.members", [busy]);
    await expect(may(member, secret)).rejects.toThrow();
    expect(await may(member, secret)).toBe(true);
  });

  test("does not go on by a rule that was taken back while Slack was asked", async () => {
    await start();
    for (const [method, place] of [
      ["users.info", ops],
      ["conversations.info", ops],
      ["conversations.members", secret],
    ] as const) {
      access.letIn("slack", [{ ...rule("channel", place), name: place }]);
      const answer = slack.answer.bind(slack);
      const asking = spyOn(slack, "answer").mockImplementation(async (input, init) => {
        if (String(input).endsWith(method)) access.shutOut("slack", rule("channel", place));
        return await answer(input, init);
      });
      expect(await may(member, place)).toBe(false);
      asking.mockRestore();
      expect(slack.to(method)).not.toEqual([]);
      expect(access.rules("slack")).toEqual([]);
    }
  });
});

describe("Someone who is not let in", () => {
  const { member, outsider } = people;

  test("is told so once, and nobody else sees it, in a direct chat either", async () => {
    await start();
    await write(member.id, ops, { thread_ts: "1.000100" });
    await write(member.id);
    await write(outsider.id);
    await write(outsider.id, ops);
    expect(ephemeral()).toMatchObject([
      { channel: ops, thread_ts: "1.000100", user: member.id, text: notLetInText },
      { channel: dm, user: outsider.id, text: notLetInText },
    ]);
    expect(slack.to("chat.postMessage")).toEqual([]);

    setSystemTime(new Date(Date.now() + 61 * 60_000));
    await write(member.id);
    expect(ephemeral()).toHaveLength(3);
  });

  test("is told at the next time when the first did not reach them", async () => {
    await start();
    slack.instead.set("chat.postEphemeral", [
      Response.json({ ok: false, error: "user_not_in_channel" }),
    ]);
    for (const place of [ops, dm, dm]) await write(member.id, place);
    expect(ephemeral()).toMatchObject([{ channel: ops }, { channel: dm, text: notLetInText }]);
  });

  test("is answered where their command came from", async () => {
    await start();
    await command(member.id, "help");
    expect(slack.to(responseUrl)).toMatchObject([
      { response_type: "ephemeral", text: notLetInText },
    ]);
    expect(ephemeral()).toEqual([]);
  });

  test("is found by the owner, by name", async () => {
    await start();
    await write(member.id);
    await write(outsider.id, ops);
    await press(people.guest.id, stopButton, ops);
    expect(access.newcomers("slack", "").toSorted((a, b) => a.id.localeCompare(b.id))).toEqual([
      { kind: "person", id: people.guest.id, name: "Gus Guest", detail: "@gus.guest · Guest" },
      { kind: "person", id: member.id, name: "Anna Smith", detail: "@asmith" },
      {
        kind: "person",
        id: outsider.id,
        name: "Ann Outsider",
        detail: "@ann.outsider · From another workspace",
      },
    ]);
  });
});

describe("What is for one person's eyes", () => {
  const { owner } = people;
  const link = "https://wirebot.example/app#login=secret";
  const button = { label: "Open Wirebot", url: link };

  test("answers a command where it came from, and posts nothing in the chat", async () => {
    await start();
    await command(owner.id, "web");
    await received[0]?.responder.tellAlone?.("Only you see this.", { button });
    const [told] = slack.to(responseUrl);
    expect(told?.response_type).toBe("ephemeral");
    expect(JSON.stringify(told)).toContain(link);
    expect(JSON.stringify([slack.to("chat.postMessage"), ephemeral()])).not.toContain("login");
  });

  test("answers a command typed as a message, and one answered late, as an ephemeral message", async () => {
    await start();
    await write(owner.id, dm, { text: `<@${bot.id}> /web` });
    expect(received[0]?.command).toEqual({ name: "web", args: "" });
    await received[0]?.responder.tellAlone?.("Only you see this.", { button });
    await command(owner.id, "web");
    slack.instead.set(responseUrl, [new Response("expired_url", { status: 404 })]);
    await received[1]?.responder.tellAlone?.("Only you see this.", { button });
    expect(ephemeral()).toMatchObject([
      { channel: dm, user: owner.id },
      { channel: dm, user: owner.id },
    ]);
    for (const told of ephemeral()) expect(JSON.stringify(told)).toContain("login=secret");
    expect(slack.to("chat.postMessage")).toEqual([]);
  });

  test("stays in the thread it answers", async () => {
    await start();
    await write(owner.id, ops, { thread_ts: "1.000100" });
    await received[0]?.responder.tellAlone?.("Only you see this.");
    expect(ephemeral()).toMatchObject([{ channel: ops, thread_ts: "1.000100", user: owner.id }]);
  });
});

describe("The journal", () => {
  const { owner } = people;

  test("keeps no key to what is Wirebot's own", async () => {
    await start();
    await command(owner.id, "status");
    await press(owner.id, stopButton);
    // As a press of a link in a message that one person alone sees: Slack tells no message.
    await press(
      owner.id,
      { action_id: "wirebot_link", url: "https://w.example/app#login=secret" },
      dm,
      {
        message: undefined,
        container: { type: "message", message_ts: "5.000001", is_ephemeral: true },
      },
    );
    await press(owner.id, { action_id: "wirebot_link" }, dm, {
      message: { ts: "6.000001", text: "https://w.example/app#login=secret" },
    });
    const lines = await journaled();
    expect(lines.map((line) => line.to_wirebot)).toEqual([true, true, true, true]);
    expect(JSON.stringify(lines)).not.toContain("secret");
    expect(lines[0]?.event).toEqual({
      command: "/wirebot",
      text: "status",
      user_id: owner.id,
      channel_id: dm,
    });
    expect(lines[1]?.event).toMatchObject({
      user: { id: owner.id },
      container: { message_ts: "5.000001" },
      actions: [stopButton],
    });
  });

  test("has what is a script's as it came", async () => {
    await start();
    const url = "https://example.com";
    await command(owner.id, "now", dm, { command: "/deploy" });
    await press(owner.id, { action_id: "deploy_yes", value: "1", url });
    await send("interactive", { type: "view_submission", trigger_id: "1", response_urls: [url] });
    const lines = await journaled();
    expect(lines.map((line) => line.to_wirebot)).toEqual([false, false, false]);
    expect(lines.map((line) => line.event)).toMatchObject([
      { response_url: responseUrl, trigger_id: "1.2.secret" },
      { message: { text: "A message" }, trigger_id: "1.2.secret", actions: [{ url }] },
      { trigger_id: "1", response_urls: [url] },
    ]);
  });
});

describe("The settings in the chat", () => {
  const { owner, member } = people;

  interface Screen {
    readonly replace_original?: boolean;
    readonly blocks: readonly { type: string; elements?: readonly Button[] }[];
  }
  const buttonsOf = ({ blocks }: Screen): readonly Button[] =>
    blocks.flatMap(({ type, elements = [] }) => (type === "actions" ? elements : []));
  /** The menu as it was last shown to the owner alone. */
  const menu = (): readonly Button[] => {
    const shown = ephemeral().at(-1) as { blocks?: string } | undefined;
    return buttonsOf({ blocks: JSON.parse(shown?.blocks ?? "[]") });
  };
  const actionsUrl = "https://hooks.slack.com/actions/T/1/secret";
  const replaced = (): Screen => slack.to(actionsUrl).at(-1) as unknown as Screen;

  test("are shown to the owner alone, and change in place", async () => {
    await start([], owner.id, chatSettings);
    await command(owner.id, "config");
    expect(received).toEqual([]);
    expect(slack.to("chat.postMessage")).toEqual([]);
    expect(ephemeral()).toMatchObject([{ channel: dm, user: owner.id }]);

    await press(owner.id, menu()[0] as Button, dm, { message: undefined });
    expect(replaced().replace_original).toBe(true);
    const codex = buttonsOf(replaced())[1] as Button;
    await press(owner.id, codex, dm, { message: undefined });
    expect(chosen).toEqual([["agent", "codex"]]);
    expect(JSON.stringify(replaced())).toContain("Saved");
  });

  test("take a press of a menu once, and none of a menu someone else made", async () => {
    await start([rule("person", member.id)], owner.id, chatSettings);
    await command(owner.id, "config");
    const first = menu()[0] as Button;
    await press(owner.id, first);
    const planted = { ...first, value: first.value?.replace(/pick:.*$/u, "set:agent:codex") ?? "" };
    await press(owner.id, planted);
    await press(owner.id, { ...first, value: "set:agent:codex" });
    expect(chosen).toEqual([]);
    expect(ephemeral().slice(1)).toMatchObject([
      { user: owner.id, text: expect.stringContaining("/wirebot config") },
      { user: owner.id, text: expect.stringContaining("/wirebot config") },
    ]);

    const live = buttonsOf(replaced())[1] as Button;
    await press(member.id, live);
    expect(chosen).toEqual([]);
    expect(ephemeral().at(-1)).toMatchObject({ user: member.id, text: ownerOnlyText });
  });

  test("leave anyone else's command to the core, which refuses it", async () => {
    await start([rule("person", member.id)], owner.id, chatSettings);
    await command(member.id, "config");
    expect(received.map((message) => message.command?.name)).toEqual(["config"]);
    expect(ephemeral()).toEqual([]);
  });

  test("are nobody's where there is no owner", async () => {
    await start([rule("workspace", ownWorkspace)], undefined, chatSettings);
    await command(member.id, "config");
    expect(senders()).toEqual([member.id]);
    expect(ephemeral()).toEqual([]);
  });
});

describe("The directory", () => {
  const ids = async (words: string) =>
    (await channel.directory.search(words)).map((known) => known.id);

  test("shows the workspace, the bot's channels and some members before anything is typed", async () => {
    await start();
    expect(await channel.directory.search(" ")).toEqual([
      {
        kind: "workspace",
        id: team,
        name: "Acme",
        detail: "Everyone in the workspace, guests excepted",
      },
      { kind: "channel", id: ops, name: "#ops", detail: "1 member" },
      { kind: "channel", id: "G0PRIVATE", name: "#team-secret", detail: "3 members" },
      { kind: "person", id: people.member.id, name: "Anna Smith", detail: "@asmith" },
      { kind: "person", id: people.other.id, name: "Dana Andersen", detail: "@dana.andersen" },
      {
        kind: "person",
        id: people.owner.id,
        name: "Olga Owner",
        detail: "@olga.owner · CEO",
        picture: "https://a/o",
      },
    ]);
  });

  test("finds people and channels by any of their names, and those whose name begins so first", async () => {
    await start();
    expect(await ids("an")).toEqual([people.member.id, people.other.id]);
    expect(await ids("@ANNIE")).toEqual([people.member.id]);
    expect(await ids("asmith")).toEqual([people.member.id]);
    expect(await ids("#SEC")).toEqual(["G0PRIVATE"]);
    expect(await ids("acme")).toEqual([team]);
    expect(await ids("nobody at all")).toEqual([]);
    expect(await channel.directory.search("general")).toEqual([
      {
        kind: "channel",
        id: general,
        name: "#general",
        detail: "42 members · Invite the bot there",
      },
    ]);
  });

  test("finds by an id typed whole whomever a list leaves out, but no bot", async () => {
    await start();
    expect(await ids(people.outsider.id.toLowerCase())).toEqual([people.outsider.id]);
    expect(await ids(people.app.id)).toEqual([]);
    expect(await ids(general)).toEqual([general]);
    expect(await ids("C0NOWHERE")).toEqual([]);
  });

  test("reads Slack's lists once for many searches", async () => {
    await start();
    await Promise.all(["a", "an", "ann"].map(ids));
    await ids("anna");
    expect(slack.to("users.list").map(({ cursor }) => cursor)).toEqual([
      undefined,
      ...["2", "4", "6", "8"],
    ] as never);
    expect(slack.to("conversations.list")).toHaveLength(2);
  });

  test("waits as long as Slack asks, and has the whole list after", async () => {
    await start();
    const busy = new Response("", { status: 429, headers: { "retry-after": "1" } });
    slack.instead.set("users.list", [busy]);
    expect(await ids("asmith")).toEqual([people.member.id]);
  });

  test("calls nobody missing while a list has not come whole", async () => {
    await start();
    const first = () => Response.json({ ok: true, ...page("members", Object.values(people)) });
    slack.instead.set("users.list", [first(), trouble(), first(), trouble()]);
    expect(await ids("annie")).toEqual([people.member.id]);
    await expect(ids("dana")).rejects.toThrow("still listing");
    expect(await ids("dana")).toEqual([people.other.id]);
    expect(await ids("nobody at all")).toEqual([]);
  });

  test("still finds people when the app may not see channels", async () => {
    await start();
    slack.instead.set("conversations.list", [Response.json({ ok: false, error: "missing_scope" })]);
    expect(await ids("anna")).toEqual([people.member.id]);
    expect(await ids("ops")).toEqual([]);
    expect(slack.to("conversations.list")).toHaveLength(1);
  });

  test("says how someone is known now", async () => {
    await start();
    const { directory } = channel;
    expect(directory.kinds).toEqual(["person", "channel", "workspace"]);
    expect(await directory.lookUp(rule("person", people.guest.id))).toMatchObject({
      name: "Gus Guest",
      detail: "@gus.guest · Guest",
    });
    expect(await directory.lookUp(rule("channel", ops))).toMatchObject({ name: "#ops" });
    for (const id of [team, ownWorkspace]) {
      expect(await directory.lookUp(rule("workspace", id))).toMatchObject({
        id: team,
        name: "Acme",
      });
    }
    expect(await directory.lookUp(rule("workspace", "T0000002"))).toBeUndefined();
    expect(await directory.lookUp(rule("person", "U0UNKNOWN"))).toBeUndefined();
    expect(await directory.lookUp(rule("channel", "C0NOWHERE"))).toBeUndefined();
  });
});

describe("Files people send", () => {
  const file = {
    id: "F1",
    name: "notes.txt",
    mimetype: "text/plain",
    size: 10,
    url_private: "https://files.slack.com/files-pri/T-F1/notes.txt",
  };
  const upload = { subtype: "file_share", files: [file] };
  /** A message with a file, once it is read: the disk takes its time. */
  const sent = async (): Promise<InboundMessage> => {
    const before = received.length;
    await write(people.owner.id, dm, upload);
    while (received.length === before) await Bun.sleep(5);
    return received[before] as InboundMessage;
  };

  test("go into a new folder in the workspace, by the path the agent is told", async () => {
    await start();
    const [attachment] = (await sent()).attachments;
    expect(attachment?.path).toStartWith(join(folder, "attachments"));
    expect(attachment?.path).toEndWith("/01-notes.txt");
    expect(readFileSync(attachment?.path ?? "", "utf8")).toBe("bytes of /files-pri/T-F1/notes.txt");
  });

  test("leave nothing behind where there are none, and go through no planted link", async () => {
    await start();
    await write(people.owner.id);
    expect(() => readdirSync(join(folder, "attachments"))).toThrow();

    const closed = join(folder, "closed");
    mkdirSync(closed);
    mkdirSync(join(folder, "attachments"));
    const id = "00000000-0000-4000-8000-000000000000";
    symlinkSync(closed, join(folder, "attachments", id));
    const naming = spyOn(crypto, "randomUUID").mockReturnValue(id);
    restore.push(() => naming.mockRestore());
    const { attachments, text } = await sent();
    expect(attachments).toEqual([]);
    expect(text).toContain("notes.txt (text/plain, 10 B) was not attached");
    expect(readdirSync(closed)).toEqual([]);
  });
});
