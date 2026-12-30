/**
 * All workspaces of this Wirebot, each running with bots of its own. The main
 * one has the environment's bots and is there as long as Wirebot is; the
 * others people make in the web app or from Telegram, and one that cannot run
 * says why there and is tried again, while the rest go on.
 */
import { randomBytes } from "node:crypto";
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
import { withTimeout } from "../shared/async.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { capitalize, latinWords } from "../shared/text.js";
import { ownTemporary, workspaceConfig, workspaceFolder } from "./config.js";
import { whyNotIsolated } from "./isolation.js";
import {
  type BotVariables,
  mainWorkspaceId,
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

/** A workspace since its last start: it is starting until it has one or the other. */
interface Run {
  /** Settles once it has. */
  readonly started: Promise<void>;
  workspace?: Workspace;
  problem?: string;
}

/** How long a failed workspace waits before it is tried again: Discord lets a bot log in 1,000 times a day. */
const retryMs = 2 * 60_000;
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
  /** While all of them are to stop and start anew. */
  #restart: Promise<void> | undefined;
  #stopping: Promise<unknown> = Promise.resolve();
  #web: WebApp = { publicUrl: () => undefined, exists: false };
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
    this.startMissing();
    const main = this.#runs.get(mainWorkspaceId);
    await main?.started;
    if (main?.workspace === undefined) {
      throw new BridgeError(main?.problem ?? "There is no main workspace.", "NO_MAIN_WORKSPACE");
    }
    return main.workspace;
  }

  public async stop(): Promise<void> {
    this.#stopped = true;
    await this.stopAll();
  }

  /** A workspace that runs, once it has started if it is about to. */
  public async running(id: string): Promise<Workspace | undefined> {
    const started = async (): Promise<Workspace | undefined> => {
      if (!this.#runs.has(id)) await this.#restart;
      const run = this.#runs.get(id);
      await run?.started;
      return run?.workspace;
    };
    // No longer than a person waits for a page.
    return await withTimeout(started(), patienceMs, "It is still starting.").catch(() => undefined);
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
    const id = newId(name);
    await this.change({ id, name, skills: [], bots: null }, changes);
    this.startMissing();
    await this.running(id);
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
    if (changes.bots !== undefined) void this.restart();
  }

  /** Delete a workspace with all its files, once it has stopped. */
  public async delete(id: string): Promise<void> {
    if (id === mainWorkspaceId) {
      throw new BridgeError("The main workspace stays.", "MAIN_WORKSPACE");
    }
    this.stored(id);
    await this.#store.remove(id);
    const gone = this.restart().then(async () => {
      for (const folder of [workspaceFolder(this.#config, id), ownTemporary(id)])
        await rm(folder, { recursive: true, force: true, maxRetries: 3 });
    });
    // The person may not be there any more to be told.
    gone.catch((error: unknown) =>
      this.#logger.error("Could not delete a workspace's files", error, { workspace: id }),
    );
    const later = "It stops, and its files are deleted, once every other workspace has started.";
    await withTimeout(gone, patienceMs, later);
  }

  /** Keep the workspaces' agents to their own files, or stop doing so. */
  public async setIsolated(on: boolean): Promise<void> {
    const { fixed, problem } = this.isolation;
    if (fixed) throw new BridgeError("WIREBOT_ISOLATION decides on this.", "NO_ISOLATION");
    if (on && problem !== undefined) throw new BridgeError(problem, "NO_ISOLATION");
    if (on === this.isolated) return;
    await this.#store.setIsolated(on);
    void this.restart();
  }

  /** A link by which a person makes a Telegram bot for the workspace of this name, or a new one. */
  public async newBotLink(name: string): Promise<string> {
    const main = await this.running(mainWorkspaceId);
    const maker = main?.channels.find((channel) => channel.newBotLink !== undefined);
    if (maker?.newBotLink === undefined) {
      throw new BridgeError(
        "Only the main workspace's Telegram bot can make another, and it has none. Make one with @BotFather and give its token.",
        "NO_BOT_MANAGEMENT",
      );
    }
    return await withTimeout(
      maker.newBotLink(name),
      patienceMs,
      "Telegram does not answer. Try again later.",
    );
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

  /**
   * Stop all workspaces and start them as they are stored by then. With one
   * at a time a bot that moves would be in two of them for a while.
   */
  private async restart(): Promise<void> {
    this.#restart ??= (async () => {
      // A messenger may keep one that starts waiting, and the others go on meanwhile.
      await Promise.all([...this.#runs.values()].map(async ({ started }) => await started));
      await this.stopAll();
      this.#restart = undefined;
      this.startMissing();
    })();
    await this.#restart;
  }

  private async stopAll(): Promise<void> {
    const runs = [...this.#runs.values()];
    this.#runs.clear();
    const stop = async (run: Run): Promise<void> => {
      await run.started;
      await run.workspace?.stop();
    };
    // Those that a restart is stopping already are waited for too.
    this.#stopping = Promise.all([this.#stopping, ...runs.map(stop)]);
    await this.#stopping;
  }

  /** Start those that do not run. The place of each among all, which only a restart changes, gives it its ports. */
  private startMissing(): void {
    if (this.#stopped || this.#restart !== undefined) return;
    for (const [slot, { id }] of this.#store.list().entries()) {
      if (!this.#runs.has(id)) this.#runs.set(id, this.run(id, slot));
    }
  }

  private run(id: string, slot: number): Run {
    const logger = id === mainWorkspaceId ? this.#logger : this.#logger.child({ workspace: id });
    const started = async (): Promise<void> => {
      try {
        run.workspace = await this.launch(id, slot, logger);
      } catch (error) {
        run.problem = errorMessage(error);
        logger.error("A workspace could not start", error);
        const again = (): void => {
          // All may have started anew since.
          if (this.#runs.get(id) !== run) return;
          this.#runs.delete(id);
          this.startMissing();
        };
        setTimeout(again, retryMs).unref();
      }
    };
    const run: Run = { started: Promise.resolve().then(started) };
    return run;
  }

  private async launch(id: string, slot: number, logger: Logger): Promise<Workspace> {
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
      this.#channelsFor,
    );
  }

  /** The bots of a workspace; undefined when they were sealed with another token. */
  private messengers(stored: StoredWorkspace): Messengers | undefined {
    if (stored.id === mainWorkspaceId) return this.#config;
    const bots = this.#store.bots(stored);
    return bots === undefined ? undefined : messengersFrom(bots);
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
    const { workspace, problem }: Partial<Run> = this.#runs.get(id) ?? {};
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
    const workspace = await this.running(id);
    // That is no reason to sign them out.
    if (workspace === undefined && this.#store.get(id) !== undefined)
      throw new BridgeError("Your workspace does not run yet. Try again soon.", "NOT_RUNNING");
    const channel = workspace?.channels.find(({ name }) => name === person.provider);
    return (await channel?.isAuthorizedAdmin?.(person)) ?? false;
  }

  /** `/workspace`: in which one the chat is, and in the main one the others, and how to make one. */
  private async answer(id: string, name: string, messenger: string): Promise<WorkspaceAnswer> {
    if (id !== mainWorkspaceId) {
      return {
        text: `This bot works in “${this.stored(id).name}”, which has files, accounts and settings of its own. The main workspace's bot makes others and lists them all.`,
      };
    }
    if (name.length === 0 || messenger !== "telegram") {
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
    const known = this.list().find((workspace) => isSameName(workspace, name));
    if (known?.bots.some((bot) => bot.messenger === messenger))
      return { text: `It is there already, with a bot of its own:\n\n${listed(known)}` };
    return {
      text: `Press the button and Telegram makes the bot. Its name there is the workspace's, so leave “${name}” as it is. I'll set the workspace up as soon as the bot is there.`,
      button: { label: "Make the bot", kind: "url", url: await this.newBotLink(name) },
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
    // Telegram does not say by which link a bot was made, so its own name alone decides whose it is.
    const known = this.#store.list().find((stored) => isSameName(stored, name));
    const isFree = known !== undefined && this.messengers(known)?.telegram === undefined;
    const id = isFree
      ? known.id
      : await this.create({ name: known === undefined ? name : `@${username}`, bots });
    if (isFree) await this.update(id, { bots });
    const { name: called, state, problem } = this.get(id);
    // One that was there starts anew, whatever it did before.
    if (state === "failed" && !isFree)
      return `“${called}” has the bot @${username} now, but does not run: ${problem}`;
    const isReady = state === "running" && !isFree ? "is ready" : "is starting";
    return `“${called}” ${isReady}: open @${username} and press Start. It has files, accounts and settings of its own, so sign in to a provider there first.`;
  }
}

function listed({ name, bots, state, problem }: WorkspaceView): string {
  const called = bots.map((bot) => bot.name ?? capitalize(bot.messenger)).join(", ");
  const trouble = state === "failed" ? ` — it does not run: ${problem}` : "";
  return `• ${name}: ${called.length === 0 ? "no bot yet" : called}${trouble}`;
}

function isSameName(workspace: Pick<StoredWorkspace, "name">, name: string): boolean {
  return workspace.name.toLowerCase() === name.trim().toLowerCase();
}

/** An id for a new workspace, and so its folder's name: partly random, as one deleted may have had the name and still leave files. */
function newId(name: string): string {
  const words = latinWords(name).join("-").slice(0, 30).replace(/-$/u, "");
  return `${words || "workspace"}-${randomBytes(3).toString("hex")}`;
}

function withoutSecrets(bots: BotVariables): WorkspaceView["variables"] {
  const secrets: ReadonlySet<string> = new Set(messengerTokenKeys);
  return Object.fromEntries(
    Object.entries(bots).map(([variable, value]) => [variable, secrets.has(variable) || value]),
  );
}
