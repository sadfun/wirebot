/**
 * All workspaces of this Wirebot, each running with bots of its own. The main
 * one has the environment's bots and is there as long as Wirebot is; the
 * others people make in the web app or from Telegram, and one that cannot run
 * says why there, while the rest go on.
 *
 * Each starts at most once while Wirebot runs: with its first bot. For what
 * would stop one, as another bot or its deletion, all of Wirebot ends and is
 * started again (`restartStatus`), so that no workspace meets what is left of its
 * last run, and each goes on after a change as it does after any other stop.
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
import {
  type ChannelFactory,
  type Stoppable,
  startWorkspace,
  stopAll,
  type WebApp,
  type Workspace,
} from "./workspace.js";

export interface WorkspaceBot {
  readonly messenger: string;
  readonly name?: string | undefined;
  /** Why it does not work while others of the workspace do. */
  readonly problem?: string | undefined;
}

/** A workspace as the web app shows it. */
export interface WorkspaceView {
  readonly id: string;
  readonly name: string;
  readonly isMain: boolean;
  /** Where everything of it is. */
  readonly folder: string;
  /** Without a bot it does not run, and is `idle`. */
  readonly state: "running" | "starting" | "failed" | "idle";
  /** Why it does not run. */
  readonly problem?: string | undefined;
  readonly bots: readonly WorkspaceBot[];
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

/** A workspace since its start: it is starting until it has one or the other. */
interface Run {
  /** What of it a stop ends. */
  readonly resources: Stoppable[];
  /** Settles once it has. */
  started: Promise<void>;
  workspace?: Workspace;
  problem?: string;
}

/** What Wirebot is ended with to be started again, by Docker's restart policy: EX_TEMPFAIL. */
export const restartStatus = 75;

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
  /** Aborted once Wirebot is to end: from then on nothing starts. */
  readonly #ending: AbortController;
  /** The change that Wirebot ends for, on its way to the disk. */
  #saved: Promise<void> = Promise.resolve();
  #web: WebApp = { publicUrl: () => undefined, exists: false };

  public constructor(
    config: AppConfig,
    logger: Logger,
    ending: AbortController,
    channelsFor?: ChannelFactory,
  ) {
    this.#config = config;
    this.#logger = logger;
    this.#ending = ending;
    this.#channelsFor = channelsFor;
    const { telegram, slack, discord } = config;
    const secrets = [telegram, slack, discord].flatMap((bot) => bot?.botToken ?? []);
    this.#store = new WorkspaceStore(
      join(config.dataDirectory, "workspaces.json"),
      // Without a bot of its own Wirebot does not run, but in tests.
      secrets.length === 0 ? [crypto.randomUUID()] : secrets,
      logger.child({ component: "workspace-store" }),
    );
  }

  /** Read which workspaces there are. */
  public async load(): Promise<void> {
    await this.#store.load();
  }

  /** Start all of them, and wait for the main one. */
  public async start(web: WebApp): Promise<Workspace> {
    this.#web = web;
    void this.deleteFiles();
    for (const { id } of this.#store.list()) this.run(id);
    const main = this.#runs.get(mainWorkspaceId);
    await main?.started;
    this.#ending.signal.throwIfAborted();
    if (main?.workspace === undefined) {
      throw new BridgeError(main?.problem ?? "There is no main workspace.", "NO_MAIN_WORKSPACE");
    }
    return main.workspace;
  }

  /** Stop them all: one that is still starting gives up first, so that nothing comes up after this. */
  public async stop(): Promise<void> {
    this.#ending.abort();
    await Promise.all(
      [...this.#runs.values()].map(async ({ started, resources }) => {
        await started;
        await stopAll(resources, this.#logger);
      }),
    );
    // Its failure is told to whoever asked for the change.
    await this.#saved.catch(() => undefined);
  }

  /** A workspace that runs, once it has started if it is about to. */
  public async running(id: string): Promise<Workspace | undefined> {
    const run = this.#runs.get(id);
    // No longer than a person waits for a page.
    if (run !== undefined && !this.isEnding)
      await withTimeout(run.started, patienceMs, "It is still starting.").catch(() => undefined);
    return run?.workspace;
  }

  /** Wirebot ends, to be started again as the workspaces are stored by then. */
  public get isEnding(): boolean {
    return this.#ending.signal.aborted;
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
  public announce(): void {
    for (const workspace of this.workspaces()) workspace.announce();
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
    const taken = new Set(this.#store.list().map((stored) => stored.slot));
    let slot = 0;
    while (taken.has(slot)) slot += 1;
    const made = this.changed({ id: newId(name), name, skills: [], slot, bots: null }, changes);
    await this.#store.put(made);
    this.run(made.id);
    await this.running(made.id);
    return made.id;
  }

  public async update(id: string, changes: WorkspaceChanges): Promise<void> {
    const stored = this.stored(id);
    if (id === mainWorkspaceId && (changes.bots ?? changes.skills) !== undefined) {
      throw new BridgeError(
        "The main workspace has the bots of the environment, and skills of its own.",
        "MAIN_WORKSPACE",
      );
    }
    const saved = this.#store.put(this.changed(stored, changes));
    // Whatever else changed, it reads as it goes.
    if (changes.bots !== undefined && this.#runs.has(id)) this.restart(saved);
    await saved;
    this.run(id);
    if (changes.bots !== undefined) await this.running(id);
  }

  /** Delete a workspace with all its files: one that runs, once it has stopped. */
  public async delete(id: string): Promise<void> {
    if (id === mainWorkspaceId) {
      throw new BridgeError("The main workspace stays.", "MAIN_WORKSPACE");
    }
    this.stored(id);
    const saved = this.#store.remove(id);
    if (this.#runs.has(id)) this.restart(saved);
    await saved;
    await this.deleteFiles();
  }

  /** Keep the workspaces' agents to their own files, or stop doing so. */
  public async setIsolated(on: boolean): Promise<void> {
    const { fixed, problem } = this.isolation;
    if (fixed) throw new BridgeError("WIREBOT_ISOLATION decides on this.", "NO_ISOLATION");
    if (on && problem !== undefined) throw new BridgeError(problem, "NO_ISOLATION");
    if (on === this.isolated) return;
    const saved = this.#store.setIsolated(on);
    this.restart(saved);
    await saved;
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

  /** End Wirebot for a change, once that is written. To be called at once: nothing may start on it here. */
  private restart(saved: Promise<void>): void {
    this.#logger.info("Wirebot ends, to be started again with a change to its workspaces");
    this.#saved = saved;
    this.#ending.abort(restartStatus);
  }

  /** Delete what the deleted workspaces have left, but for one that runs until Wirebot ends. */
  private async deleteFiles(): Promise<void> {
    for (const id of this.#store.deleted.filter((deleted) => !this.#runs.has(deleted))) {
      try {
        for (const folder of [workspaceFolder(this.#config, id), ownTemporary(id)])
          await rm(folder, { recursive: true, force: true, maxRetries: 3 });
        await this.#store.forget(id);
      } catch (error) {
        // The next start tries again.
        this.#logger.error("Could not delete a workspace's files", error, { workspace: id });
      }
    }
  }

  /** Start a workspace, unless it has started before, has no bot or is deleted by now. */
  private run(id: string): void {
    const stored = this.#store.get(id);
    if (this.isEnding || this.#runs.has(id) || stored === undefined || !hasBots(stored)) return;
    const logger = id === mainWorkspaceId ? this.#logger : this.#logger.child({ workspace: id });
    const run: Run = { resources: [], started: Promise.resolve() };
    this.#runs.set(id, run);
    run.started = this.launch(id, run.resources, logger).then(
      (workspace) => {
        run.workspace = workspace;
      },
      async (error: unknown) => {
        // What came up of it, the stop stops.
        if (this.isEnding) return;
        await stopAll(run.resources.splice(0), logger);
        run.problem = errorMessage(error);
        logger.error("A workspace could not start", error);
      },
    );
  }

  private async launch(id: string, resources: Stoppable[], logger: Logger): Promise<Workspace> {
    const isMain = id === mainWorkspaceId;
    const stored = (): StoredWorkspace => this.stored(id);
    const messengers = this.messengers(stored());
    if (messengers === undefined) {
      throw new BridgeError(
        "Its bots' tokens were kept under those of the main workspace's bots, which are all others now. Enter all of them again: the first you enter replaces them.",
        "SEALED_BOTS",
      );
    }
    // Known only here of a bot that the environment has since: the earlier one keeps it.
    const all = this.#store.list();
    this.refuseTaken(messengers, all.slice(0, all.indexOf(stored())));
    const config = await workspaceConfig(this.#config, {
      stored,
      messengers,
      isolated: this.isolated,
    });
    return await startWorkspace(
      config,
      {
        webApp: this.#web,
        browserAuth: this.browserAuth,
        workspaceCommand: async (name, messenger) => await this.answer(id, name, messenger),
        ...(isMain ? { botMade: async (bot) => await this.botMade(bot) } : {}),
        ending: this.#ending.signal,
      },
      resources,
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

  private changed(stored: StoredWorkspace, changes: WorkspaceChanges): StoredWorkspace {
    const { name = stored.name, skills = stored.skills } = changes;
    if (this.#store.list().some((other) => other.id !== stored.id && isSameName(other, name))) {
      throw new BridgeError(`There is a workspace “${name}” already.`, "WORKSPACE_NAME");
    }
    let { bots } = stored;
    if (changes.bots !== undefined) {
      const variables = Object.entries({ ...this.#store.bots(stored), ...changes.bots });
      const next = Object.fromEntries(variables.filter(([, value]) => value !== ""));
      const others = this.#store.list().filter((other) => other.id !== stored.id);
      this.refuseTaken(messengersFrom(next), others);
      bots = this.#store.seal(next);
    }
    return { ...stored, name, skills, bots };
  }

  /** A messenger sends each message to one that listens to a bot, so a bot is of one workspace. */
  private refuseTaken(messengers: Messengers, others: readonly StoredWorkspace[]): void {
    const holder = this.holderOf(messengers, others);
    if (holder === undefined) return;
    throw new BridgeError(`This bot is “${holder.name}”'s already.`, "BOT_TAKEN");
  }

  /** Which of these workspaces has one of the bots. */
  private holderOf(
    messengers: Messengers,
    among: readonly StoredWorkspace[],
  ): StoredWorkspace | undefined {
    const bots = botIds(messengers);
    return among.find((other) =>
      botIds(this.messengers(other) ?? {}).some((bot) => bots.includes(bot)),
    );
  }

  private view(stored: StoredWorkspace): WorkspaceView {
    const { id, name, skills } = stored;
    const { workspace, problem }: Partial<Run> = this.#runs.get(id) ?? {};
    const names = new Map(workspace?.channels.map((channel) => [channel.name, channel.botName]));
    const problems = workspace?.problems;
    const { telegram, slack, discord } = this.messengers(stored) ?? {};
    const state = this.stateOf(stored);
    return {
      id,
      name,
      isMain: id === mainWorkspaceId,
      folder: workspaceFolder(this.#config, id),
      state,
      problem: state === "failed" ? problem : undefined,
      bots: Object.entries({ telegram, slack, discord }).flatMap(([messenger, bot]) =>
        bot === undefined
          ? []
          : [{ messenger, name: names.get(messenger), problem: problems?.get(messenger) }],
      ),
      variables: withoutSecrets(this.#store.bots(stored) ?? {}),
      skills,
      mcpServers: workspace?.controller.mcpServers ?? [],
    };
  }

  private stateOf(stored: StoredWorkspace): WorkspaceView["state"] {
    if (!hasBots(stored)) return "idle";
    const { workspace, problem }: Partial<Run> = this.#runs.get(stored.id) ?? {};
    if (this.isEnding || (workspace ?? problem) === undefined) return "starting";
    return workspace === undefined ? "failed" : "running";
  }

  private async isAdmin(person: ProviderReference, id: string): Promise<boolean> {
    const workspace = await this.running(id);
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
    const holder = this.holderOf(messengersFrom(bots), this.#store.list());
    if (holder !== undefined) {
      if (this.messengers(holder)?.telegram?.botToken !== token) {
        await this.update(holder.id, { bots: { TELEGRAM_BOT_TOKEN: token } });
      }
      return undefined;
    }
    // Telegram does not say by which link a bot was made, so its own name alone decides whose it is.
    const known = this.#store.list().find((stored) => isSameName(stored, name));
    const its = known && this.messengers(known);
    // One whose bots cannot be read may have one.
    const isFree = known !== undefined && its !== undefined && its.telegram === undefined;
    const id = isFree
      ? known.id
      : await this.create({ name: known === undefined ? name : `@${username}`, bots });
    if (isFree) await this.update(id, { bots });
    const { name: called, state, problem } = this.get(id);
    if (state === "failed")
      return `“${called}” has the bot @${username} now, but does not run: ${problem}`;
    const isReady = state === "running" ? "is ready" : "is starting";
    return `“${called}” ${isReady}: open @${username} and press Start. It has files, accounts and settings of its own, so sign in to a provider there first.`;
  }
}

/** The main one's are the environment's, which the store does not have. */
function hasBots({ id, bots }: StoredWorkspace): boolean {
  return id === mainWorkspaceId || bots !== null;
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
