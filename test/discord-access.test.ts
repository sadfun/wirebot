/** The Discord connector against a Discord of its own: a Gateway and a REST API that say what the tests need. */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApplicationCommandType,
  ChannelType,
  ComponentType,
  DefaultRestOptions,
  GatewayOpcodes,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  PermissionFlagsBits,
} from "discord.js";
import type { SettingsSnapshot } from "../src/agents/settings.js";
import { DiscordChannel } from "../src/channels/discord/channel.js";
import { discordDeliveryTarget } from "../src/channels/discord/references.js";
import { Journal } from "../src/channels/journal.js";
import type { Admission, Known, Subject } from "../src/core/access.js";
import type { InboundMessage, Inbox, ProviderReference } from "../src/core/channel.js";
import { notLetInText, ownerOnlyText } from "../src/core/commands.js";
import { Logger } from "../src/shared/logger.js";

type Json = Record<string, unknown>;

interface Call {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: Json;
}

const id = (number: number): string => `9000000000000000${String(number).padStart(2, "0")}`;
const person = (number: number, username: string, more: Json = {}): Json & { id: string } => ({
  id: id(number),
  username,
  global_name: null,
  discriminator: "0",
  avatar: null,
  ...more,
});

const bot = person(1, "wirebot", { bot: true });
const owner = person(2, "olga", { global_name: "Olga" });
const anna = person(3, "anna.k", { global_name: "Anna", avatar: "a_1234" });
const boris = person(4, "boris", { global_name: "Boris" });
const helper = person(5, "annabot", { bot: true });
const people = [bot, owner, anna, boris, helper];

const acme = id(10);
const general = id(11);
const random = id(12);
const closed = id(13);
const ideas = id(14);
const voice = id(15);
const thread = id(16);
const post = id(17);
const hidden = id(18);
const home = id(20);
const lobby = id(21);
const direct = (user: Json & { id: string }): string => `8${user.id.slice(1)}`;

const allOfIt = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.CreatePublicThreads,
  PermissionFlagsBits.SendMessagesInThreads,
  PermissionFlagsBits.AttachFiles,
]
  .reduce((all, flag) => all | flag, 0n)
  .toString();

const channel = (
  channelId: string,
  guildId: string,
  name: string,
  type: ChannelType,
  more = {},
) => ({
  id: channelId,
  guild_id: guildId,
  name,
  type,
  position: 0,
  permission_overwrites: [],
  ...more,
});
const threadOf = (threadId: string, parentId: string, name: string) =>
  channel(threadId, parentId === lobby ? home : acme, name, ChannelType.PublicThread, {
    parent_id: parentId,
    owner_id: bot.id,
    message_count: 0,
    member_count: 1,
    thread_metadata: {
      archived: false,
      locked: false,
      auto_archive_duration: 1440,
      archive_timestamp: "2027-01-01T00:00:00Z",
    },
  });
const server = (guildId: string, name: string, channels: Json[], more: Json = {}): Json => ({
  id: guildId,
  name,
  unavailable: false,
  icon: null,
  owner_id: owner.id,
  member_count: 1,
  roles: [{ id: guildId, name: "@everyone", permissions: allOfIt, position: 0, color: 0 }],
  channels,
  threads: [],
  members: [{ user: bot, roles: [], joined_at: "2027-01-01T00:00:00Z", flags: 0 }],
  emojis: [],
  stickers: [],
  features: [],
  premium_tier: 0,
  ...more,
});
const servers = [
  server(
    acme,
    "Acme",
    [
      channel(general, acme, "general", ChannelType.GuildText, {
        permission_overwrites: [
          { id: anna.id, type: 1, allow: PermissionFlagsBits.ManageThreads.toString(), deny: "0" },
        ],
      }),
      channel(random, acme, "random", ChannelType.GuildText),
      channel(closed, acme, "general-closed", ChannelType.GuildText, {
        permission_overwrites: [
          { id: acme, type: 0, allow: "0", deny: PermissionFlagsBits.ViewChannel.toString() },
          { id: anna.id, type: 1, allow: PermissionFlagsBits.ViewChannel.toString(), deny: "0" },
        ],
      }),
      channel(ideas, acme, "ideas", ChannelType.GuildForum, { available_tags: [] }),
      channel(voice, acme, "general voice", ChannelType.GuildVoice),
    ],
    {
      icon: "5678",
      member_count: 1234,
      threads: [
        threadOf(thread, general, "An old task"),
        threadOf(post, ideas, "A post"),
        { ...threadOf(hidden, general, "Between us"), type: ChannelType.PrivateThread },
      ],
    },
  ),
  server(home, "Home of Anna", [channel(lobby, home, "lobby", ChannelType.GuildText)]),
];

/** Who is in Acme, which alone answers what is asked of its members. */
const members = new Map([
  [anna.id, { user: anna, nick: "Annie" }],
  [boris.id, { user: boris, nick: null }],
  [helper.id, { user: helper, nick: null }],
]);

/** Who is in the private thread, besides the bot. */
const inHidden = new Set<string>();

class FakeDiscord {
  public readonly calls: Call[] = [];
  /** Statuses to answer with, by path. */
  public readonly failures = new Map<string, number>();
  #socket: Bun.ServerWebSocket<unknown> | undefined;
  /** The id of the last message the bot wrote. */
  public lastMessage = "";
  #sequence = 0;
  #lastId = 0;
  readonly #gateway = Bun.serve({
    port: 0,
    fetch: (request, listening) =>
      listening.upgrade(request) ? undefined : new Response("", { status: 400 }),
    websocket: {
      open: (socket) => {
        this.#socket = socket;
        this.send({ op: GatewayOpcodes.Hello, d: { heartbeat_interval: 45_000 } });
      },
      message: (_socket, text) => {
        const { op } = JSON.parse(String(text)) as { op: number };
        if (op === GatewayOpcodes.Heartbeat) this.send({ op: GatewayOpcodes.HeartbeatAck });
        if (op !== GatewayOpcodes.Identify) return;
        this.dispatch("READY", {
          v: 10,
          user: bot,
          session_id: "session",
          resume_gateway_url: this.url,
          guilds: servers.map((one) => ({ id: one.id, unavailable: true })),
          application: { id: bot.id, flags: 0 },
        });
        for (const one of servers) this.dispatch("GUILD_CREATE", one);
      },
    },
  });

  private get url(): string {
    return `ws://127.0.0.1:${this.#gateway.port}`;
  }

  public newId(): string {
    this.#lastId += 1;
    return `7${String(this.#lastId).padStart(17, "0")}`;
  }

  public dispatch(t: string, d: unknown): void {
    this.#sequence += 1;
    this.send({ op: GatewayOpcodes.Dispatch, t, s: this.#sequence, d });
  }

  /** What was asked of the API, in order. */
  public asked(method: string, path: RegExp): readonly Call[] {
    return this.calls.filter((call) => call.method === method && path.test(call.path));
  }

  public async answer(url: string, init: { method?: string; body?: unknown }): Promise<Response> {
    const { pathname, searchParams } = new URL(url);
    const method = init.method ?? "GET";
    const path = decodeURIComponent(pathname).replace(/^\/api\/v10/u, "");
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Json) : {};
    this.calls.push({ method, path, query: searchParams, body });
    const failure = this.failures.get(path);
    if (failure !== undefined)
      return Response.json({ message: "No.", code: 0 }, { status: failure });
    const found = this.found(path, searchParams, body);
    if (found === undefined)
      return Response.json({ message: "Unknown.", code: 0 }, { status: 404 });
    return found === null ? new Response(null, { status: 204 }) : Response.json(found);
  }

  public async stop(): Promise<void> {
    await this.#gateway.stop(true);
  }

  private send(payload: Json): void {
    this.#socket?.send(JSON.stringify(payload));
  }

  /** `null` is done with nothing to say, and undefined nothing of Discord's. */
  private found(path: string, query: URLSearchParams, body: Json): unknown {
    const [, root, first = "", second, third] = path.split("/");
    if (path === "/gateway/bot") {
      const limit = { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 };
      return { url: this.url, shards: 1, session_start_limit: limit };
    }
    if (root === "applications") return [];
    if (root === "interactions") return null;
    if (root === "users") return people.find((one) => one.id === first);
    if (root === "guilds" && third === "search" && first === acme) {
      const sought = query.get("query") ?? "";
      return [...members.values()]
        .filter(({ user, nick }) =>
          [String(user.username), nick ?? ""].some((name) => name.toLowerCase().startsWith(sought)),
        )
        .map((member) => ({ ...member, roles: [], flags: 0 }));
    }
    if (root === "guilds" && second === "members" && first === acme)
      return members.get(third ?? "");
    if (root === "webhooks") return this.message(direct(owner), body);
    if (root !== "channels") return undefined;
    if (second === "typing") return null;
    if (second === "thread-members") {
      return first === hidden && inHidden.has(third ?? "")
        ? { id: first, user_id: third, join_timestamp: "2027-01-01T00:00:00Z", flags: 0 }
        : undefined;
    }
    if (second === "messages" && path.endsWith("/threads")) {
      return threadOf(this.newId(), first, String(body.name));
    }
    if (second === "messages") return this.message(first, body);
    const recipient = people.find((one) => direct(one) === first);
    return recipient && { id: first, type: ChannelType.DM, recipients: [recipient] };
  }

  private message(channelId: string, { content = "" }: Json): Json {
    this.lastMessage = this.newId();
    return {
      id: this.lastMessage,
      channel_id: channelId,
      author: bot,
      content,
      type: 0,
      timestamp: "2027-01-01T00:00:00Z",
      ...emptyMessage,
    };
  }
}

const emptyMessage = {
  mentions: [],
  mention_roles: [],
  attachments: [],
  embeds: [],
  components: [],
  flags: 0,
};

const logger = new Logger("error");
const rules: Subject[] = [];
const met: Known[] = [];
const received: InboundMessage[] = [];
/** What the core does with a message before it is done with it. */
let answering: ((message: InboundMessage) => Promise<void>) | undefined;
const settings = new Map([["claude.model", "opus"]]);
let folder: string;
let discord: FakeDiscord;
let connector: DiscordChannel;
const { makeRequest } = DefaultRestOptions;
const realFetch = globalThis.fetch;

const admission: Admission = {
  owner: owner.id,
  subjects: rules,
  has: (kind, sought) => rules.some((rule) => rule.kind === kind && rule.id === sought),
  letIn: () => undefined,
  met: (known) => void met.push(known),
  left: () => undefined,
  moved: () => undefined,
};
const inbox: Inbox = {
  arriving: () => ({ signal: new AbortController().signal, done: () => undefined }),
  received: async (message) => {
    await answering?.(message);
    received.push(message);
  },
  suggest: async () => [{ label: "Opus", value: "opus" }],
};
const chatSettings = {
  read: async (): Promise<SettingsSnapshot> =>
    ({
      fields: [...settings].map(([key, value]) => ({
        key,
        label: "Model",
        value,
        selected: value,
        choices: ["opus", "haiku"].map((choice) => ({ value: choice, label: choice })),
      })),
      problems: [],
    }) as unknown as SettingsSnapshot,
  set: async (key: string, value: string | undefined) => void settings.set(key, value ?? ""),
};

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "wirebot-discord-"));
  discord = new FakeDiscord();
  DefaultRestOptions.makeRequest = async (url, init) => (await discord.answer(url, init)) as never;
  connector = new DiscordChannel(
    { botToken: "x".repeat(60), access: { owner: owner.id, letIn: [], namesOwner: true } },
    admission,
    join(folder, "attachments"),
    new Journal(join(folder, "discord.jsonl"), logger),
    logger,
    chatSettings,
  );
  await connector.start(inbox, new AbortController().signal);
});

afterAll(async () => {
  await connector.stop();
  await discord.stop();
  DefaultRestOptions.makeRequest = makeRequest;
  globalThis.fetch = realFetch;
  await rm(folder, { recursive: true, force: true });
});

beforeEach(() => {
  rules.length = 0;
  met.length = 0;
  received.length = 0;
  discord.calls.length = 0;
  discord.failures.clear();
  inHidden.clear();
  settings.set("claude.model", "opus");
  answering = undefined;
});

async function until<T>(find: () => T | undefined | false): Promise<T> {
  for (let tries = 0; tries < 400; tries += 1) {
    const found = find();
    if (found !== undefined && found !== false) return found;
    await Bun.sleep(5);
  }
  throw new Error("It did not come.");
}

/** What a journal's line says, once it is there. */
async function journalOf(eventId: string): Promise<{ to_wirebot: boolean; event: { d: Json } }> {
  for (let tries = 0; tries < 400; tries += 1) {
    const lines = await readFile(join(folder, "discord.jsonl"), "utf8").catch(() => "");
    const line = lines.split("\n").find((one) => one.includes(`"id":"${eventId}"`));
    if (line !== undefined) return JSON.parse(line);
    await Bun.sleep(5);
  }
  throw new Error("It is not in the journal.");
}

interface Where {
  readonly channelId: string;
  readonly guildId?: string;
}

const inGeneral = { channelId: general, guildId: acme };
const typeOf = (channelId: string): ChannelType =>
  [thread, post].includes(channelId) ? ChannelType.PublicThread : ChannelType.GuildText;

/** Somebody writes; the id of the message. */
function write(
  from: Json,
  { channelId, guildId }: Where,
  content: string,
  more: Json = {},
): string {
  const messageId = discord.newId();
  const mentioned = content.includes(`<@${bot.id}>`);
  discord.dispatch("MESSAGE_CREATE", {
    id: messageId,
    channel_id: channelId,
    channel_type: guildId === undefined ? ChannelType.DM : typeOf(channelId),
    ...(guildId === undefined ? {} : { guild_id: guildId, member: { roles: [], flags: 0 } }),
    author: from,
    content,
    type: 0,
    timestamp: "2027-01-01T00:00:00Z",
    ...emptyMessage,
    mentions: mentioned ? [bot] : [],
    ...more,
  });
  return messageId;
}

const mention = `<@${bot.id}> hello`;

/** Whether Wirebot takes a message: it is the journal that says so first. */
async function takes(from: Json, where: Where, content: string, more?: Json): Promise<boolean> {
  return (await journalOf(write(from, where, content, more))).to_wirebot;
}

/** Somebody uses one of Discord's own controls; the id and the token of the interaction. */
function interact(
  from: Json & { id: string },
  { channelId, guildId }: Where,
  type: InteractionType,
  data: Json,
  more: Json = {},
): { id: string; token: string } {
  const interactionId = discord.newId();
  const token = `token-${interactionId}`;
  discord.dispatch("INTERACTION_CREATE", {
    id: interactionId,
    token,
    application_id: bot.id,
    type,
    version: 1,
    channel_id: channelId,
    channel:
      guildId === undefined
        ? { id: channelId, type: ChannelType.DM, recipients: [from] }
        : { id: channelId, type: typeOf(channelId), guild_id: guildId },
    ...(guildId === undefined
      ? { user: from }
      : { guild_id: guildId, member: { user: from, roles: [], flags: 0, permissions: "0" } }),
    entitlements: [],
    authorizing_integration_owners: {},
    app_permissions: "0",
    locale: "en-US",
    attachment_size_limit: 1,
    data,
    ...more,
  });
  return { id: interactionId, token };
}

function command(from: Json & { id: string }, where: Where, name: string, more: Json = {}) {
  const data = { id: id(90), name, type: ApplicationCommandType.ChatInput, ...more };
  return interact(from, where, InteractionType.ApplicationCommand, data);
}

function press(
  from: Json & { id: string },
  where: Where,
  messageId: string,
  customId: string,
  values?: readonly string[],
) {
  const control =
    values === undefined
      ? { component_type: ComponentType.Button }
      : { component_type: ComponentType.StringSelect, values };
  const message = {
    id: messageId,
    channel_id: where.channelId,
    author: bot,
    content: "",
    type: 0,
    timestamp: "2027-01-01T00:00:00Z",
    ...emptyMessage,
  };
  const data = { custom_id: customId, ...control };
  return interact(from, where, InteractionType.MessageComponent, data, { message });
}

/** The first answer to an interaction. */
async function answerTo({ id: interactionId }: { id: string }): Promise<Json> {
  const path = new RegExp(`^/interactions/${interactionId}/`, "u");
  return (await until(() => discord.asked("POST", path)[0])).body;
}

const onlyForThem = (content: string) => ({
  type: InteractionResponseType.ChannelMessageWithSource,
  data: expect.objectContaining({ content, flags: MessageFlags.Ephemeral }),
});

const asPerson = (user: Json & { id: string }): ProviderReference => ({
  provider: "discord",
  resource: "user",
  id: user.id,
});

describe("Whom Discord's messages are taken from", () => {
  test("the owner and a person let in by name, wherever they write", async () => {
    rules.push({ kind: "person", id: anna.id });
    for (const from of [owner, anna]) {
      expect(await takes(from, { channelId: direct(from) }, "hello")).toBe(true);
      expect(await takes(from, inGeneral, mention)).toBe(true);
      expect(await takes(from, { channelId: lobby, guildId: home }, mention)).toBe(true);
      // Nobody else is asked anything: it is no message to the bot.
      expect(await takes(from, inGeneral, "hello all")).toBe(false);
    }
    await until(() => received.length === 6);
    expect(received.map(({ sender }) => sender.displayName)).toContain("Anna");
  });

  test("everyone in a channel let in, its threads and its posts, and nowhere else", async () => {
    rules.push({ kind: "channel", id: general }, { kind: "channel", id: ideas });
    expect(await takes(boris, inGeneral, mention)).toBe(true);
    expect(await takes(boris, { channelId: thread, guildId: acme }, "go on")).toBe(true);
    expect(await takes(boris, { channelId: post, guildId: acme }, mention)).toBe(true);
    expect(await takes(boris, { channelId: random, guildId: acme }, mention)).toBe(false);
    expect(await takes(boris, { channelId: lobby, guildId: home }, mention)).toBe(false);
    expect(await takes(boris, { channelId: direct(boris) }, "hello")).toBe(false);
  });

  test("a command in a thread the bot knows nothing of yet, by its channel", async () => {
    rules.push({ kind: "channel", id: general });
    const old = threadOf(id(63), general, "Archived long ago");
    const data = { id: id(90), name: "status", type: ApplicationCommandType.ChatInput };
    const where = { channelId: old.id, guildId: acme };
    interact(boris, where, InteractionType.ApplicationCommand, data, { channel: old });
    expect((await until(() => received[0])).command?.name).toBe("status");
  });

  test("everyone in all channels of a server let in, and not in a direct chat", async () => {
    rules.push({ kind: "server", id: acme });
    for (const channelId of [general, random, thread, post]) {
      expect(await takes(boris, { channelId, guildId: acme }, mention)).toBe(true);
    }
    expect(await takes(boris, { channelId: lobby, guildId: home }, mention)).toBe(false);
    expect(await takes(boris, { channelId: direct(boris) }, "hello")).toBe(false);
  });

  test("no bot and no webhook, whatever lets others in there", async () => {
    rules.push({ kind: "server", id: acme }, { kind: "person", id: helper.id });
    expect(await takes(helper, inGeneral, mention)).toBe(false);
    expect(await takes(boris, inGeneral, mention, { webhook_id: id(80) })).toBe(false);
    expect(met).toEqual([]);
  });
});

describe("Those who are not let in", () => {
  test("are told so once in a direct chat, and met by silence in a server", async () => {
    const stranger = person(40, "zoe", { global_name: "Zoe" });
    const where = { channelId: direct(stranger) };
    write(stranger, where, "hello");
    await until(
      () => discord.asked("POST", new RegExp(`^/channels/${where.channelId}/messages`, "u"))[0],
    );
    write(stranger, where, "hello?");
    write(stranger, inGeneral, mention);
    await until(() => met.length === 3);
    write(owner, inGeneral, mention);
    await until(() => received.length === 1);

    const posted = discord.asked("POST", /\/messages$/u);
    expect(posted.map(({ path, body }) => [path, body.content])).toEqual([
      [`/channels/${where.channelId}/messages`, notLetInText],
    ]);
    expect(met[0]).toMatchObject({ kind: "person", id: stranger.id, name: "Zoe", detail: "@zoe" });
  });

  test("are told at the next time when the first did not reach them", async () => {
    const stranger = person(42, "yan");
    const where = { channelId: direct(stranger) };
    const path = `/channels/${where.channelId}/messages`;
    const posted = () => discord.asked("POST", /\/messages$/u);
    const failing = spyOn(console, "error").mockImplementation(() => undefined);
    discord.failures.set(path, 403);
    write(stranger, where, "hello");
    await until(() => failing.mock.calls.length > 0);
    failing.mockRestore();
    discord.failures.clear();
    write(stranger, where, "hello?");
    await until(() => posted().length === 2);
    expect(posted()[1]).toMatchObject({ path, body: { content: notLetInText } });
  });

  test("have every press and command answered, for them alone", async () => {
    const tried = [
      command(boris, inGeneral, "status"),
      command(boris, { channelId: direct(boris) }, "web"),
      press(boris, inGeneral, id(70), "tx:stop:"),
      press(boris, inGeneral, id(70), "wirebot_ask:0123456789abcdef:0"),
      press(boris, inGeneral, id(70), "wirebot_cfg:field", ["claude.model"]),
    ];
    for (const interaction of tried) {
      expect(await answerTo(interaction)).toEqual(onlyForThem(notLetInText));
    }
    expect(met).toHaveLength(tried.length);
    expect(received).toEqual([]);
  });

  test("are completed nothing", async () => {
    const typing = (from: Json & { id: string }) =>
      interact(from, { channelId: direct(from) }, InteractionType.ApplicationCommandAutocomplete, {
        id: id(90),
        name: "model",
        type: ApplicationCommandType.ChatInput,
        options: [{ name: "model", type: 3, value: "o", focused: true }],
      });
    expect(await answerTo(typing(boris))).toMatchObject({ data: { choices: [] } });
    expect(await answerTo(typing(owner))).toMatchObject({ data: { choices: [{ value: "opus" }] } });
  });

  test("cannot answer a question they were asked before, until they are let in again", async () => {
    rules.push({ kind: "channel", id: general });
    const question = { prompt: "Go on?", options: [{ id: "yes", label: "Yes" }] };
    const answer = connector
      .responder(discordDeliveryTarget(thread), asPerson(boris))
      .ask(question);
    const posted = await until(() => discord.asked("POST", /\/messages$/u)[0]);
    const customId = /wirebot_ask:\w+:0/u.exec(JSON.stringify(posted.body))?.[0] ?? "";
    const where = { channelId: thread, guildId: acme };

    rules.length = 0;
    const refused = press(boris, where, id(71), customId);
    expect(await answerTo(refused)).toEqual(onlyForThem(notLetInText));

    rules.push({ kind: "channel", id: general });
    press(boris, where, id(71), customId);
    expect(await answer).toEqual(["yes"]);
  });
});

describe("Whom work goes on for unattended", () => {
  const at = discordDeliveryTarget;

  test("the owner and a person let in by name, without asking Discord", async () => {
    rules.push({ kind: "person", id: anna.id });
    expect(await connector.admits(asPerson(owner), at(id(60)))).toBe(true);
    expect(await connector.admits(asPerson(anna), at(direct(anna)))).toBe(true);
    expect(await connector.admits({ ...asPerson(owner), provider: "slack" }, at(general))).toBe(
      false,
    );
    expect(discord.calls).toEqual([]);
  });

  test("whoever is let in by a place, while they are in its server", async () => {
    rules.push({ kind: "channel", id: general });
    expect(await connector.admits(asPerson(boris), at(general))).toBe(true);
    expect(await connector.admits(asPerson(boris), at(thread))).toBe(true);
    expect(await connector.admits(asPerson(boris), at(random))).toBe(false);
    expect(await connector.admits(asPerson(boris), at(direct(boris)))).toBe(false);
    expect(await connector.admits(asPerson(person(41, "gone")), at(general))).toBe(false);
  });

  test("only those of them who still see the channel", async () => {
    for (const rule of [
      { kind: "channel", id: closed } as const,
      { kind: "server", id: acme } as const,
    ]) {
      rules.splice(0, 1, rule);
      expect(await connector.admits(asPerson(anna), at(closed))).toBe(true);
      expect(await connector.admits(asPerson(boris), at(closed))).toBe(false);
    }
  });

  test("in a private thread, only who is still in it or manages threads there", async () => {
    for (const rule of [
      { kind: "channel", id: general } as const,
      { kind: "channel", id: hidden } as const,
      { kind: "server", id: acme } as const,
    ]) {
      rules.splice(0, 1, rule);
      inHidden.add(boris.id);
      expect(await connector.admits(asPerson(boris), at(hidden))).toBe(true);
      inHidden.clear();
      expect(await connector.admits(asPerson(boris), at(hidden))).toBe(false);
      expect(await connector.admits(asPerson(anna), at(hidden))).toBe(true);
    }
    discord.failures.set(`/channels/${hidden}/thread-members/${boris.id}`, 500);
    await expect(connector.admits(asPerson(boris), at(hidden))).rejects.toThrow();
  });

  test("nobody by a rule that was taken back while Discord was asked", async () => {
    rules.push({ kind: "server", id: acme });
    const answer = discord.answer.bind(discord);
    const asking = spyOn(discord, "answer").mockImplementation(async (url, init) => {
      rules.length = 0;
      return await answer(url, init);
    });
    const isLetIn = await connector.admits(asPerson(boris), at(general));
    asking.mockRestore();
    expect(isLetIn).toBe(false);
    expect(discord.asked("GET", /\/members\//u)).toHaveLength(1);
  });

  test("nobody in a channel that is gone, and no answer while Discord gives none", async () => {
    rules.push({ kind: "server", id: acme });
    expect(await connector.admits(asPerson(boris), at(id(61)))).toBe(false);
    discord.failures.set(`/guilds/${acme}/members/${boris.id}`, 500);
    await expect(connector.admits(asPerson(boris), at(general))).rejects.toThrow();
  });
});

describe("What only one person is to read", () => {
  test("goes in the hidden answer to a command from the menu, while it waits", async () => {
    const button = { label: "Open", url: "https://wirebot.example/app#login=secret" };
    answering = async ({ responder }) => await responder.tellAlone?.("Your link.", { button });
    const interaction = command(owner, { channelId: direct(owner) }, "web");
    expect(await answerTo(interaction)).toMatchObject({
      type: InteractionResponseType.DeferredChannelMessageWithSource,
      data: { flags: MessageFlags.Ephemeral },
    });
    const { responder } = await until(() => received[0]);
    const given = discord.asked("PATCH", /^\/webhooks\/.*\/messages\/@original$/u);
    expect(JSON.stringify(given.map(({ body }) => body))).toContain("#login=secret");
    // Given once, the place is no more.
    expect(responder.tellAlone).toBeUndefined();
    expect(discord.asked("POST", /^\/channels\//u)).toEqual([]);
  });

  test("has no such place in answer to a message, or to what all see", async () => {
    const places: boolean[] = [];
    answering = async ({ responder }) => void places.push(responder.tellAlone !== undefined);
    write(owner, { channelId: direct(owner) }, "!web");
    await until(() => places.length === 1);
    command(owner, { channelId: direct(owner) }, "new");
    await until(() => places.length === 2);
    expect(places).toEqual([false, false]);
  });
});

test("The journal has no token of an interaction that is Wirebot's, and all of any other", async () => {
  const own = command(owner, { channelId: direct(owner) }, "web");
  const scripts = command(owner, inGeneral, "deploy", { guild_id: acme });
  const line = await journalOf(own.id);
  expect(line.to_wirebot).toBe(true);
  expect(JSON.stringify(line)).not.toContain(own.token);
  expect(line.event.d).toMatchObject({ data: { name: "web" }, user: { id: owner.id } });
  expect(await journalOf(scripts.id)).toMatchObject({
    to_wirebot: false,
    event: { d: { token: scripts.token } },
  });
});

describe("The settings in the chat", () => {
  const where = { channelId: direct(owner) };
  const screens = () => discord.asked("PATCH", /\/messages\/@original$/u);

  test("change by the menus of a hidden answer, and by no others", async () => {
    const answers = screens().length;
    expect(await answerTo(command(owner, where, "config"))).toMatchObject({
      data: { flags: MessageFlags.Ephemeral },
    });
    await until(() => screens().length > answers);
    const menu = discord.lastMessage;
    const pick = (from: Json & { id: string }, messageId: string) =>
      press(from, where, messageId, "wirebot_cfg:value:claude.model", ["haiku"]);

    const planted = await answerTo(pick(owner, id(72)));
    expect(JSON.stringify(planted)).toContain("/config");
    rules.push({ kind: "person", id: anna.id });
    expect(await answerTo(pick(anna, menu))).toEqual(onlyForThem(ownerOnlyText));
    expect(settings.get("claude.model")).toBe("opus");

    pick(owner, menu);
    await until(() => settings.get("claude.model") === "haiku");
    await until(() => JSON.stringify(screens().at(-1)?.body).includes("Saved"));
  });

  test("are not put in a message, which agents can change", async () => {
    write(owner, where, "!config");
    const posted = await until(() => discord.asked("POST", /^\/channels\/\d+\/messages$/u)[0]);
    expect(String(posted.body.content)).toContain("Pick `/config`");
    expect(posted.body.components ?? []).toEqual([]);
    expect(received).toEqual([]);
  });
});

test("A message's files are saved in a folder of its own, and none is left for those that failed", async () => {
  globalThis.fetch = (async (url: URL) =>
    url.pathname.endsWith("report.txt")
      ? new Response("All is well.")
      : new Response("", { status: 500 })) as unknown as typeof fetch;
  const attachment = (name: string) => ({
    id: discord.newId(),
    filename: name,
    size: 12,
    url: `https://cdn.discordapp.com/attachments/${name}`,
    proxy_url: `https://media.discordapp.net/attachments/${name}`,
  });
  write(owner, { channelId: direct(owner) }, "Read it", {
    attachments: [attachment("report.txt"), attachment("lost.txt")],
  });
  const message = await until(() => received[0]);
  const path = message.attachments[0]?.path ?? "";
  expect(path).toStartWith(join(folder, "attachments"));
  expect(await readFile(path, "utf8")).toBe("All is well.");
  expect(message.text).toContain("lost.txt");

  const before = await readdir(join(folder, "attachments"));
  write(owner, { channelId: direct(owner) }, "And this", { attachments: [attachment("lost.txt")] });
  expect((await until(() => received[1])).attachments).toEqual([]);
  expect(await readdir(join(folder, "attachments"))).toEqual(before);
});

describe("The directory", () => {
  const shown = (known: readonly Known[]) => known.map(({ kind, name }) => `${kind} ${name}`);

  test("shows the servers and channels the bot sees before anything is typed", async () => {
    const all = await connector.directory.search("");
    expect(shown(all)).toEqual([
      "server Acme",
      "server Home of Anna",
      "channel #general",
      "channel #random",
      "channel #ideas",
      "channel #lobby",
    ]);
    expect(all[0]).toMatchObject({
      id: acme,
      detail: "1,234 members",
      picture: expect.stringMatching(/^https:\/\/cdn\.discordapp\.com\/icons\/.*size=64/u),
    });
    expect(all[2]).toMatchObject({ id: general, detail: "Acme" });
  });

  test("finds people, servers and channels by a name, the likeliest first", async () => {
    expect(shown(await connector.directory.search("GEN"))).toEqual(["channel #general"]);
    expect(shown(await connector.directory.search("#ran"))).toEqual(["channel #random"]);
    // One server does not answer, and holds up no other; a bot is nobody to let in.
    const found = await connector.directory.search("@ann");
    expect(shown(found)).toEqual(["person Annie", "server Home of Anna"]);
    expect(found[0]).toMatchObject({
      id: anna.id,
      detail: "@anna.k",
      picture: expect.stringMatching(/^https:\/\/cdn\.discordapp\.com\/avatars\/.*size=64/u),
    });
  });

  test("finds anyone and any place by an id", async () => {
    expect(shown(await connector.directory.search(owner.id))).toEqual(["person Olga"]);
    expect(shown(await connector.directory.search(random))).toEqual(["channel #random"]);
    expect(await connector.directory.search(id(62))).toEqual([]);
    expect(await connector.directory.search(helper.id)).toEqual([]);
  });

  test("tells how each is known now, asking Discord once in a while", async () => {
    const { directory } = connector;
    expect(await directory.lookUp({ kind: "server", id: home })).toMatchObject({
      name: "Home of Anna",
      detail: "1 member",
    });
    expect(await directory.lookUp({ kind: "channel", id: ideas })).toMatchObject({
      name: "#ideas",
    });
    expect(await directory.lookUp({ kind: "channel", id: closed })).toBeUndefined();
    expect(await directory.lookUp({ kind: "channel", id: thread })).toBeUndefined();
    for (let times = 0; times < 2; times += 1) {
      expect(await directory.lookUp({ kind: "person", id: boris.id })).toEqual({
        kind: "person",
        id: boris.id,
        name: "Boris",
        detail: "@boris",
        picture: "https://cdn.discordapp.com/embed/avatars/1.png",
      });
    }
    expect(discord.asked("GET", /^\/users\//u)).toHaveLength(1);
    expect(await directory.lookUp({ kind: "person", id: "@me" })).toBeUndefined();
  });
});
