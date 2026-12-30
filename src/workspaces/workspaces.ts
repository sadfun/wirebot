/**
 * All workspaces of this Wirebot, each running with bots of its own. The main
 * one has the environment's bots and is there as long as Wirebot is; the
 * others people make in the web app or from Telegram, and one that cannot run
 * says why there and is tried again, while the rest go on.
 */
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type AppConfig,
  type Messengers,
  type MessengerVariable,
  messengersFrom,
  messengerTokenKeys,
} from "../config/env.js";
import type { WorkspaceAnswer } from "../core/bridge.js";
import type { MadeBot, ProviderReference } from "../core/channel.js";
import type { McpServerSetting } from "../core/settings-store.js";
import type { MiniAppBot } from "../miniapp/auth.js";
import { BrowserAuth } from "../miniapp/browser-auth.js";
import { botIds } from "../native/tokens.js";
import { KeyedSerialQueue, withTimeout } from "../shared/async.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { capitalize, latinWords } from "../shared/text.js";
import { ownTemporary, workspaceConfig, workspaceFolder } from "./config.js";
import { whyNotIsolated } from "./isolation.js";
import {
  type BotVariables,
  mainWorkspaceId,
  nameSchema,
  type StoredWorkspace,
  type WorkspaceChanges,
  WorkspaceStore,
} from "./store.js";
import { type ChannelFactory, startWorkspace, type WebApp, type Workspace } from "./workspace.js";

/** A workspace as the web app shows it. */
export interface WorkspaceView {
  readonly id: string;
  readonly name: string;
  readonly isMain: boolean;
  /** Where everything of it is. */
  readonly folder: string;
  readonly state: "running" | "starting" | "failed";
  /** Why it does not run. */
  readonly problem?: string | undefined;
  readonly bots: readonly { readonly messenger: string; readonly name?: string | undefined }[];
  /** Its bots' variables as `.env` would name them; of a secret one, that it is there. */
  readonly variables: Readonly<Partial<Record<MessengerVariable, string | true>>>;
  /** The skills of the main workspace that it has too. */
  readonly skills: readonly string[];
  readonly mcpServers: readonly McpServerSetting[];
}

export interface IsolationView {
  readonly on: boolean;
  /** The environment says so, and the web app cannot change it. */
  readonly fixed: boolean;
  /** Why it cannot be turned on. */
  readonly problem?: string | undefined;
}

/** A workspace that was told to run: it is starting until it has one or the other. */
interface Run {
  readonly slot: number;
  readonly stopping: AbortController;
  workspace?: Workspace;
  problem?: string;
  /** It failed, and is tried again after this time. */
  retryMs?: number;
  retry?: NodeJS.Timeout;
}

/** How long a failed workspace waits before it is tried again: twice as long each time, up to a limit. */
const firstRetryMs = 60_000;
const longestRetryMs = 60 * 60_000;
/** How long a request of the web app waits for a workspace that is starting. */
const patienceMs = 15_000;

export class Workspaces {
  /** Who may use the web app: an admin of a workspace's bot, for as long as the bot says so. */
  public readonly browserAuth = new BrowserAuth(
    async (person, workspace) => await this.isAdmin(person, workspace),
  );
  readonly #config: AppConfig;
  readonly #logger: Logger;
  readonly #channelsFor: ChannelFactory | undefined;
  readonly #store: WorkspaceStore;
  readonly #runs = new Map<string, Run>();
  readonly #queue = new KeyedSerialQueue();
  #web: WebApp = { publicUrl: () => undefined, exists: false };
  /** The workspaces that people were given links to make bots for, by name, the last one last. */
  readonly #expected = new Set<string>();
  /** The ids of those being deleted, which no new one gets until their files are gone. */
  readonly #leaving = new Set<string>();
  #stopped = false;

  private constructor(
    config: AppConfig,
    logger: Logger,
    channelsFor: ChannelFactory | undefined,
    store: WorkspaceStore,
  ) {
    this.#config = config;
    this.#logger = logger;
    this.#channelsFor = channelsFor;
    this.#store = store;
  }

  /** Read which workspaces there are; `channelsFor` makes other connectors than the messengers'. */
  public static async open(
    config: AppConfig,
    logger: Logger,
    channelsFor?: ChannelFactory,
  ): Promise<Workspaces> {
    const { telegram, slack, discord } = config;
    const secret = telegram?.botToken ?? slack?.botToken ?? discord?.botToken;
    const store = new WorkspaceStore(
      join(config.dataDirectory, "workspaces.json"),
      // Without a bot of its own Wirebot does not run, but in tests.
      secret ?? crypto.randomUUID(),
      logger.child({ component: "workspace-store" }),
    );
    await store.load();
    return new Workspaces(config, logger, channelsFor, store);
  }

  /** Start all of them, and wait for the main one. */
  public async start(web: WebApp): Promise<Workspace> {
    this.#web = web;
    for (const { id } of this.#store.list()) void this.run(id);
    await this.#queue.settled(mainWorkspaceId);
    const main = this.#runs.get(mainWorkspaceId);
    if (main?.workspace === undefined) {
      throw new BridgeError(main?.problem ?? "Wirebot was stopped.", "NO_MAIN_WORKSPACE");
    }
    return main.workspace;
  }

  public async stop(): Promise<void> {
    this.#stopped = true;
    await Promise.all([...this.#runs.keys()].map(async (id) => await this.run(id)));
  }

  /** A workspace that runs, once it has started if it is about to. */
  public async running(id: string): Promise<Workspace | undefined> {
    await this.settled(id);
    const run = this.#runs.get(id);
    // One that takes long to stop is not to be used any more.
    return run?.stopping.signal.aborted === true ? undefined : run?.workspace;
  }

  /** Whether any of them would have its work cut short by a stop. */
  public get busy(): boolean {
    return this.workspaces().some(({ controller }) => controller.busy);
  }

  /** The Telegram bots whose buttons open the web app. */
  public miniAppBots(): readonly MiniAppBot[] {
    return this.#store.list().flatMap((stored) => {
      const telegram = this.messengers(stored)?.telegram;
      return telegram === undefined ? [] : [{ workspace: stored.id, ...telegram }];
    });
  }

  /** Tell the messengers that the web app is at another address. */
  public announce(url: string): void {
    for (const workspace of this.workspaces()) void workspace.announce(url);
  }

  public list(): readonly WorkspaceView[] {
    return this.#store.list().map((stored) => this.view(stored));
  }

  public get(id: string): WorkspaceView {
    return this.view(this.stored(id));
  }

  public get isolation(): IsolationView {
    const { container, isolation } = this.#config;
    return {
      on: this.isolated,
      fixed: isolation !== undefined,
      problem: whyNotIsolated(container),
    };
  }

  public async create(changes: WorkspaceChanges): Promise<string> {
    const name = changes.name ?? "Workspace";
    const id = this.freeId(name);
    await this.change({ id, name, skills: [], bots: null }, changes);
    void this.run(id);
    await this.settled(id);
    return id;
  }

  public async update(id: string, changes: WorkspaceChanges): Promise<void> {
    const stored = this.stored(id);
    if (id === mainWorkspaceId && (changes.bots ?? changes.skills) !== undefined) {
      throw new BridgeError(
        "The main workspace has the bots of the environment, and skills of its own.",
        "MAIN_WORKSPACE",
      );
    }
    await this.change(stored, changes);
    // Whatever else changed, it reads as it goes.
    if (changes.bots === undefined) return;
    void this.run(id);
    await this.settled(id);
  }

  /** Stop a workspace and delete it with all its files. */
  public async delete(id: string): Promise<void> {
    if (id === mainWorkspaceId) {
      throw new BridgeError("The main workspace stays.", "MAIN_WORKSPACE");
    }
    this.stored(id);
    this.#leaving.add(id);
    try {
      await this.#store.remove(id);
      await this.run(id);
      const folders = [workspaceFolder(this.#config, id), ownTemporary(id)];
      await this.#queue.run(id, async () => {
        for (const folder of folders)
          await rm(folder, { recursive: true, force: true, maxRetries: 3 });
      });
    } finally {
      this.#leaving.delete(id);
    }
  }

  /** Keep the workspaces' agents to their own files, or stop doing so: all of them start anew. */
  public async setIsolated(on: boolean): Promise<void> {
    const { fixed, problem } = this.isolation;
    if (fixed) throw new BridgeError("WIREBOT_ISOLATION decides on this.", "NO_ISOLATION");
    if (on && problem !== undefined) throw new BridgeError(problem, "NO_ISOLATION");
    if (on === this.isolated) return;
    await this.#store.setIsolated(on);
    for (const { id } of this.#store.list()) void this.run(id);
    await this.settled(mainWorkspaceId);
  }

  /** A link by which a person makes a Telegram bot for a workspace, or for a new one of this name. */
  public async newBotLink(called: string): Promise<string> {
    const { data: name, error } = nameSchema.safeParse(called);
    if (name === undefined) {
      throw new BridgeError(error.issues.map(({ message }) => message).join(" "), "WORKSPACE_NAME");
    }
    const main = await this.running(mainWorkspaceId);
    const maker = main?.channels.find((channel) => channel.newBotLink !== undefined);
    if (maker?.newBotLink === undefined) {
      throw new BridgeError(
        "Only the main workspace's Telegram bot can make another, and it has none. Make one with @BotFather and give its token.",
        "NO_BOT_MANAGEMENT",
      );
    }
    const link = await withTimeout(
      maker.newBotLink(name),
      patienceMs,
      "Telegram does not answer. Try again later.",
    );
    this.#expected.delete(name);
    this.#expected.add(name);
    return link;
  }

  private has(id: string): boolean {
    return this.#store.get(id) !== undefined;
  }

  private get isolated(): boolean {
    const { isolation } = this.#config;
    return isolation === undefined ? this.#store.isolated : isolation === "on";
  }

  private workspaces(): readonly Workspace[] {
    return [...this.#runs.values()].flatMap(({ workspace }) => workspace ?? []);
  }

  private stored(id: string): StoredWorkspace {
    const stored = this.#store.get(id);
    if (stored === undefined) throw new BridgeError("There is no such workspace.", "NO_WORKSPACE");
    return stored;
  }

  /** Until what is asked of a workspace is done, though no longer than a person waits for a page. */
  private async settled(id: string): Promise<void> {
    await withTimeout(this.#queue.settled(id), patienceMs, "It is still starting.").catch(
      () => undefined,
    );
  }

  /**
   * Run a workspace as it is stored now, anew if it runs, or stop it if it is
   * no more. It never rejects: what went wrong is the run's `problem`.
   */
  private async run(id: string): Promise<void> {
    // One that is only starting is not waited for.
    this.#runs.get(id)?.stopping.abort(new BridgeError("It was stopped.", "STOPPED"));
    await this.#queue.run(id, async () => {
      const before = this.#runs.get(id);
      clearTimeout(before?.retry);
      await before?.workspace?.stop();
      this.#runs.delete(id);
      if (this.#stopped || !this.has(id)) return;
      const run: Run = { slot: this.freeSlot(id), stopping: new AbortController() };
      this.#runs.set(id, run);
      const logger = id === mainWorkspaceId ? this.#logger : this.#logger.child({ workspace: id });
      try {
        run.workspace = await this.started(id, run, logger);
      } catch (error) {
        run.problem = errorMessage(error);
        if (run.stopping.signal.aborted) return;
        logger.error("A workspace could not start", error);
        run.retryMs = Math.min((before?.retryMs ?? firstRetryMs / 2) * 2, longestRetryMs);
        run.retry = setTimeout(() => void this.run(id), run.retryMs).unref();
      }
    });
  }

  private async started(id: string, { slot, stopping }: Run, logger: Logger): Promise<Workspace> {
    const isMain = id === mainWorkspaceId;
    const stored = (): StoredWorkspace => this.stored(id);
    const messengers = this.messengers(stored());
    if (messengers === undefined) {
      throw new BridgeError(
        "Its bots' tokens were kept under a token of the main workspace's bot, which has changed since. Enter them again.",
        "SEALED_BOTS",
      );
    }
    const config = await workspaceConfig(this.#config, {
      stored,
      messengers,
      isolated: this.isolated,
      slot,
    });
    return await startWorkspace(
      config,
      {
        webApp: this.#web,
        browserAuth: this.browserAuth,
        workspaceCommand: async (name, messenger) => await this.answer(id, name, messenger),
        ...(isMain ? { botMade: async (bot) => await this.botMade(bot) } : {}),
      },
      logger,
      stopping.signal,
      this.#channelsFor,
    );
  }

  /** The bots of a workspace; undefined when they were sealed with another token. */
  private messengers(stored: StoredWorkspace): Messengers | undefined {
    if (stored.id === mainWorkspaceId) return this.#config;
    const bots = this.#store.bots(stored);
    return bots === undefined ? undefined : messengersFrom(bots);
  }

  /** The smallest number that no other workspace has; the main one's is 0. */
  private freeSlot(id: string): number {
    if (id === mainWorkspaceId) return 0;
    const taken = new Set([...this.#runs.values()].map(({ slot }) => slot));
    let slot = 1;
    while (taken.has(slot)) slot += 1;
    return slot;
  }

  /** An id for a new workspace, whose folder must not be there. */
  private freeId(name: string): string {
    const words = latinWords(name).join("-").slice(0, 30).replace(/-$/u, "");
    const stem = words.length === 0 ? "workspace" : words;
    const isTaken = (id: string): boolean =>
      this.has(id) || this.#leaving.has(id) || existsSync(workspaceFolder(this.#config, id));
    let id = stem;
    for (let number = 2; isTaken(id); number += 1) id = `${stem}-${number}`;
    return id;
  }

  private async change(stored: StoredWorkspace, changes: WorkspaceChanges): Promise<void> {
    const { name = stored.name, skills = stored.skills } = changes;
    if (this.#store.list().some((other) => other.id !== stored.id && isSameName(other, name))) {
      throw new BridgeError(`There is a workspace “${name}” already.`, "WORKSPACE_NAME");
    }
    let { bots } = stored;
    if (changes.bots !== undefined) {
      const variables = Object.entries({ ...this.#store.bots(stored), ...changes.bots });
      const next = Object.fromEntries(variables.filter(([, value]) => value !== ""));
      const holder = this.holderOf(messengersFrom(next), stored.id);
      // A messenger sends each message to one that listens to a bot, so a bot is of one workspace.
      if (holder !== undefined) {
        throw new BridgeError(`This bot is “${holder.name}”'s already.`, "BOT_TAKEN");
      }
      bots = this.#store.seal(next);
    }
    await this.#store.put({ ...stored, name, skills, bots });
  }

  /** The workspace that has one of these bots, but for the one with this id. */
  private holderOf(messengers: Messengers, but?: string): StoredWorkspace | undefined {
    const bots = botIds(messengers);
    const has = (other: StoredWorkspace): boolean =>
      botIds(this.messengers(other) ?? {}).some((bot) => bots.includes(bot));
    return this.#store.list().find((other) => other.id !== but && has(other));
  }

  private view(stored: StoredWorkspace): WorkspaceView {
    const { id, name, skills } = stored;
    const run = this.#runs.get(id);
    const { workspace, problem } = run ?? {};
    const names = new Map(workspace?.channels.map((channel) => [channel.name, channel.botName]));
    const { telegram, slack, discord } = this.messengers(stored) ?? {};
    return {
      id,
      name,
      isMain: id === mainWorkspaceId,
      folder: workspaceFolder(this.#config, id),
      state: workspace !== undefined ? "running" : problem === undefined ? "starting" : "failed",
      problem,
      bots: Object.entries({ telegram, slack, discord }).flatMap(([messenger, bot]) =>
        bot === undefined ? [] : [{ messenger, name: names.get(messenger) }],
      ),
      variables: withoutSecrets(this.#store.bots(stored) ?? {}),
      skills,
      mcpServers: workspace?.controller.mcpServers ?? [],
    };
  }

  private async isAdmin(person: ProviderReference, id: string): Promise<boolean> {
    const channels = (await this.running(id))?.channels ?? [];
    const channel = channels.find(({ name }) => name === person.provider);
    return (await channel?.isAuthorizedAdmin?.(person)) ?? false;
  }

  /** `/workspace`: in which one the chat is, and in the main one the others, and how to make one. */
  private async answer(id: string, name: string, messenger: string): Promise<WorkspaceAnswer> {
    if (id !== mainWorkspaceId) {
      return {
        text: `This bot works in “${this.stored(id).name}”, which has files, accounts and settings of its own. The main workspace's bot makes others and lists them all.`,
      };
    }
    if (name.length === 0) {
      return {
        text: [
          "Each workspace has its own bot, files, accounts and settings:",
          this.list().map(listed).join("\n"),
          messenger === "telegram"
            ? "To make another, send /workspace with its name. To change them, open Settings → Workspaces in the web app."
            : "To make another or change them, open Settings → Workspaces in the web app.",
        ].join("\n\n"),
      };
    }
    if (messenger !== "telegram") {
      return {
        text: "Make workspaces in the web app, in Settings → Workspaces, or with the Telegram bot.",
      };
    }
    const known = this.#store.list().find((stored) => isSameName(stored, name));
    const bot = known && this.view(known).bots.find(({ messenger }) => messenger === "telegram");
    if (bot !== undefined)
      return { text: `“${known?.name}” has a bot already: ${bot.name ?? "it is starting"}.` };
    return {
      text: `Press the button and Telegram makes the bot of “${name}”. I'll set the workspace up as soon as it is there.`,
      button: {
        label: "Make the bot",
        kind: "url",
        url: await this.newBotLink(known?.name ?? name),
      },
    };
  }

  /** Somebody made a bot by a link of the main one, or one made so got another token. */
  private async botMade({ name, username, token, ownerId }: MadeBot): Promise<string | undefined> {
    const bots = { TELEGRAM_BOT_TOKEN: token, TELEGRAM_ALLOWED_USER_IDS: ownerId };
    const holder = this.holderOf(messengersFrom(bots));
    if (holder !== undefined) {
      if (this.messengers(holder)?.telegram?.botToken !== token) {
        await this.update(holder.id, { bots: { TELEGRAM_BOT_TOKEN: token } });
      }
      return undefined;
    }
    // Telegram's form has the workspace's name filled in, which a person may change there.
    const wanted = this.#expected.has(name) ? name : ([...this.#expected].at(-1) ?? name);
    this.#expected.delete(wanted);
    const known = this.#store.list().find((stored) => isSameName(stored, wanted));
    const isFree = known !== undefined && this.messengers(known)?.telegram === undefined;
    const called = isFree ? known.name : known === undefined ? wanted : `@${username}`;
    const id = isFree ? known.id : await this.create({ name: called, bots });
    if (isFree) await this.update(id, { bots });
    const { state, problem } = this.get(id);
    if (state === "failed")
      return `“${called}” has the bot @${username} now, but does not run: ${problem}`;
    const isReady = state === "running" ? "is ready" : "is starting";
    return `“${called}” ${isReady}: open @${username} and press Start. It has files, accounts and settings of its own, so sign in to a provider there first.`;
  }
}

function listed({ name, bots, state, problem }: WorkspaceView): string {
  const called = bots.map((bot) => bot.name ?? capitalize(bot.messenger)).join(", ");
  const trouble = state === "failed" ? ` — it does not run: ${problem}` : "";
  return `• ${name}: ${called.length === 0 ? "no bot yet" : called}${trouble}`;
}

function isSameName(stored: StoredWorkspace, name: string): boolean {
  return stored.name.toLowerCase() === name.trim().toLowerCase();
}

function withoutSecrets(bots: BotVariables): WorkspaceView["variables"] {
  const secrets: ReadonlySet<string> = new Set(messengerTokenKeys);
  return Object.fromEntries(
    Object.entries(bots).map(([variable, value]) => [variable, secrets.has(variable) || value]),
  );
}
