/**
 * All workspaces of this Wirebot, each running with bots of its own. The
 * environment's bots are the first one's, which is therefore always there, and
 * their admins manage all workspaces, whichever bot they come by. People make
 * the others in the web app or from Telegram, and one that cannot run says why
 * there, while the rest go on. The web app shows and changes each, whatever
 * its bots do and before it has any.
 *
 * One with bots starts at most once while Wirebot runs. For what would stop it,
 * as another bot or its deletion, all of Wirebot ends and is started again
 * (`restartStatus`), so that no workspace meets what is left of its last run, and
 * each goes on after a change as it does after any other stop. In one without a
 * bot nobody has work going: it alone ends for its first, or as it is deleted.
 */
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import {
  type AppConfig,
  type Messengers,
  type MessengerVariable,
  messengersFrom,
  messengerTokenKeys,
} from "../config/env.js";
import type { WorkspaceAnswer } from "../core/bridge.js";
import type { MadeBot, MessagingChannel, ProviderReference } from "../core/channel.js";
import type { McpServerSetting } from "../core/settings-store.js";
import type { MiniAppBot } from "../miniapp/auth.js";
import { BrowserAuth } from "../miniapp/browser-auth.js";
import { botIds } from "../native/tokens.js";
import { withTimeout } from "../shared/async.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { capitalize, latinWords } from "../shared/text.js";
import type { Database } from "../storage/database.js";
import { workspaceConfig, workspaceFolder } from "./config.js";
import {
  type BotVariables,
  firstWorkspaceId,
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
  /** The environment sets it, and alone can change it. */
  readonly isFromEnvironment: boolean;
  readonly name?: string | undefined;
  /** Why it does not work while others of the workspace do. */
  readonly problem?: string | undefined;
}

/** A workspace as the web app shows it. */
export interface WorkspaceView {
  readonly id: string;
  readonly name: string;
  /** Where everything of it is. */
  readonly folder: string;
  /** Whether one can write to it: without a bot it is `idle`. */
  readonly state: "running" | "starting" | "failed" | "idle";
  /** Why it has `failed`, or what is wrong with it while it runs. */
  readonly problem?: string | undefined;
  readonly bots: readonly WorkspaceBot[];
  /** The variables of the bots entered for it, as `.env` would name them; of a secret one, that it is there. */
  readonly variables: Readonly<Partial<Record<MessengerVariable, string | true>>>;
  /** The skills of others that it has too: by the name of each, the id of the workspace it is of. */
  readonly skills: Readonly<Record<string, string>>;
  /** Undefined until it is up. */
  readonly mcpServers: readonly McpServerSetting[] | undefined;
}

/** A workspace since its start. */
interface Run {
  /** What of it a stop ends. */
  readonly resources: Stoppable[];
  /** It is there, for the web app too, with its bots yet to connect. */
  readonly up: Promise<Workspace>;
  /** One of its bots has connected, if it has any; settles after what is known of it here. */
  readonly started: Promise<void>;
  workspace?: Workspace;
  isStarted?: boolean;
  problem?: string;
}

/** What Wirebot is ended with to be started again, by Docker's restart policy: EX_TEMPFAIL. */
export const restartStatus = 75;

const sealedText =
  "The bots entered here were kept under the tokens of those in .env, which are all others now. Enter all of them again: the first you enter replaces them.";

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
  #web: WebApp = { publicUrl: () => undefined, exists: false };

  public constructor(
    config: AppConfig,
    registry: Database,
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
      registry,
      // Without a bot of its own Wirebot does not run, but in tests.
      secrets.length === 0 ? [crypto.randomUUID()] : secrets,
    );
  }

  /** Start all of them, and wait for the first that runs: a start of which none does has failed. */
  public async start(web: WebApp): Promise<void> {
    this.#web = web;
    for (const id of this.#store.deleted) {
      void this.deleteFiles(id).catch((error: unknown) => {
        this.#logger.error("Could not delete a workspace's files", error, { workspace: id });
      });
    }
    for (const { id } of this.#store.list()) this.run(id);
    const runs = this.#store.list().flatMap((stored) => {
      const run = hasBots(stored) ? this.#runs.get(stored.id) : undefined;
      return run ?? [];
    });
    await Promise.any(runs.map(({ started }) => started)).catch(() => {
      this.#ending.signal.throwIfAborted();
      throw new BridgeError(runs.map(({ problem }) => problem).join("\n"), "NO_WORKSPACE_RUNS");
    });
    this.#ending.signal.throwIfAborted();
  }

  /** Stop them all: one that is still starting gives up first, so that nothing comes up after this. */
  public async stop(): Promise<void> {
    this.#ending.abort();
    await Promise.all(
      [...this.#runs.values()].map(async ({ started, resources }) => {
        await started.catch(() => undefined);
        await stopAll(resources, this.#logger);
      }),
    );
  }

  /** A workspace that is up, whether its bots work or not, once it is if it is about to be. */
  public async running(id: string): Promise<Workspace | undefined> {
    return await this.once("up", id);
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
      const botToken = this.messengers(stored)?.telegram?.botToken;
      return botToken === undefined ? [] : [{ workspace: stored.id, botToken }];
    });
  }

  /** Tell the messengers that the web app is at another address. */
  public announce(): void {
    for (const workspace of this.workspaces()) workspace.announce();
  }

  /** Whether a person may see and change all workspaces: an admin of a bot of the environment. */
  public async manages(person: ProviderReference): Promise<boolean> {
    const { provider } = person;
    return (
      this.isFromEnvironment(firstWorkspaceId, provider) &&
      (await this.isAdmin(person, firstWorkspaceId))
    );
  }

  public list(): readonly WorkspaceView[] {
    return this.#store.list().map((stored) => this.view(stored));
  }

  public get(id: string): WorkspaceView {
    return this.view(this.stored(id));
  }

  public async create(changes: WorkspaceChanges): Promise<string> {
    const name = changes.name ?? "Workspace";
    const taken = new Set(this.#store.list().map((stored) => stored.slot));
    let slot = 0;
    while (taken.has(slot)) slot += 1;
    const made = this.changed({ id: newId(name), name, skills: {}, slot, bots: null }, changes);
    this.#store.add(made);
    this.run(made.id);
    await this.started(made.id);
    return made.id;
  }

  public async update(id: string, changes: WorkspaceChanges): Promise<void> {
    const stored = this.stored(id);
    this.#store.change(this.changed(stored, changes));
    // Whatever else changed, it reads as it goes.
    if (changes.bots === undefined) return;
    if (hasBots(stored)) this.restart();
    else this.run(id);
    await this.started(id);
  }

  /** Delete a workspace with all its files: those of one that runs, as Wirebot starts again. */
  public async delete(id: string): Promise<void> {
    if (id === firstWorkspaceId) {
      throw new BridgeError("The bots set in .env work in it, so it stays.", "WORKSPACE_STAYS");
    }
    const stored = this.stored(id);
    const { name } = stored;
    this.#store.remove(id);
    if (hasBots(stored)) {
      this.restart();
      return;
    }
    const run = this.#runs.get(id);
    this.#runs.delete(id);
    await this.end(run);
    await this.deleteFiles(id).catch((error: unknown) => {
      throw new BridgeError(
        `“${name}” is deleted, but some of its files are still there: ${errorMessage(error)}. Wirebot tries again at its next start.`,
        "FILES_LEFT",
      );
    });
  }

  /**
   * A link by which a person makes a Telegram bot for the workspace of this
   * name, or a new one. All are made through the environment's: it is there
   * for good, and lets in those who manage the workspaces.
   */
  public async newBotLink(name: string): Promise<string> {
    const maker = await this.botMaker();
    if (maker?.newBotLink === undefined) {
      throw new BridgeError(
        "Telegram makes a bot through one that is set in .env, and there is none now. Make one with @BotFather and give its token.",
        "NO_BOT_MANAGEMENT",
      );
    }
    return await withTimeout(
      maker.newBotLink(name),
      patienceMs,
      "Telegram does not answer. Try again later.",
    );
  }

  private async botMaker(): Promise<MessagingChannel | undefined> {
    if (!this.isFromEnvironment(firstWorkspaceId, "telegram")) return undefined;
    return (await this.started(firstWorkspaceId))?.connected.get("telegram");
  }

  private workspaces(): readonly Workspace[] {
    return [...this.#runs.values()].flatMap(({ workspace }) => workspace ?? []);
  }

  private stored(id: string): StoredWorkspace {
    const stored = this.#store.get(id);
    if (stored === undefined) throw new BridgeError("There is no such workspace.", "NO_WORKSPACE");
    return stored;
  }

  /** End Wirebot for a change that is written. */
  private restart(): void {
    this.#logger.info("Wirebot ends, to be started again with a change to its workspaces");
    this.#ending.abort(restartStatus);
  }

  /** Delete what a deleted workspace has left. */
  private async deleteFiles(id: string): Promise<void> {
    const folder = workspaceFolder(this.#config, id);
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
    this.#store.forget(id);
  }

  /** A workspace that is up, once one of its bots has connected or none could. */
  private async started(id: string): Promise<Workspace | undefined> {
    return await this.once("started", id);
  }

  private async once(what: "up" | "started", id: string): Promise<Workspace | undefined> {
    const run = this.#runs.get(id);
    // No longer than a person waits for a page.
    if (run !== undefined && !this.isEnding)
      await withTimeout<unknown>(run[what], patienceMs, "It is still starting.").catch(
        () => undefined,
      );
    return run?.workspace;
  }

  /** Start a workspace, in place of its run without a bot if it has had one. */
  private run(id: string): void {
    if (this.isEnding) return;
    const logger = this.#logger.child({ workspace: id });
    const before = this.#runs.get(id);
    const resources: Stoppable[] = [];
    let messengers = messengersFrom({});
    let refused: unknown;
    try {
      messengers = this.botsOf(this.stored(id));
    } catch (error) {
      refused = error;
    }
    const up = this.end(before)
      .then(async () => await this.launch(id, messengers, resources, logger))
      .then(
        (workspace) => {
          run.workspace = workspace;
          return workspace;
        },
        async (error: unknown) => {
          // What came up of it, the stop stops.
          if (!this.isEnding) await stopAll(resources.splice(0), logger);
          throw error;
        },
      );
    const started = up
      .then(async (workspace) => {
        if (refused !== undefined) throw refused;
        await workspace.connect();
        run.isStarted = true;
      })
      .catch((error: unknown) => {
        if (!this.isEnding) {
          run.problem = errorMessage(error);
          logger.error("A workspace could not start", error);
        }
        throw error;
      });
    const run: Run = { resources, up, started };
    this.#runs.set(id, run);
    // For whoever does not wait for it.
    started.catch(() => undefined);
  }

  /** End a run without a bot. What is still on its way in it can write no more. */
  private async end(run: Run | undefined): Promise<void> {
    if (run === undefined) return;
    const workspace = await run.up.catch(() => undefined);
    await stopAll(run.resources, this.#logger);
    workspace?.storage.close();
  }

  /** The bots a workspace is to connect; throws when it cannot have them. */
  private botsOf(stored: StoredWorkspace): Messengers {
    const messengers = this.messengers(stored);
    if (messengers === undefined) throw new BridgeError(sealedText, "SEALED_BOTS");
    // Known only here of a bot that the environment has since: the earlier one keeps it.
    const all = this.#store.list();
    this.refuseTaken(
      messengers,
      all.slice(
        0,
        all.findIndex((other) => other.id === stored.id),
      ),
    );
    return messengers;
  }

  private async launch(
    id: string,
    messengers: Messengers,
    resources: Stoppable[],
    logger: Logger,
  ): Promise<Workspace> {
    const config = await workspaceConfig(this.#config, {
      stored: () => this.stored(id),
      hasOthers: () => this.#store.list().length > 1,
      messengers,
    });
    return await startWorkspace(
      config,
      {
        webApp: this.#web,
        browserAuth: this.browserAuth,
        workspaceCommand: async (name, person) => await this.answer(id, name, person),
        ...(this.isFromEnvironment(id, "telegram")
          ? { botMade: async (bot) => await this.botMade(bot) }
          : {}),
        ending: this.#ending.signal,
      },
      resources,
      logger,
      this.#channelsFor,
    );
  }

  /**
   * The bots of a workspace, the environment's before any entered for the same
   * messenger; undefined when it has only such as were sealed with another token.
   */
  private messengers(stored: StoredWorkspace): Messengers | undefined {
    const bots = this.#store.bots(stored);
    const entered = bots && messengersFrom(bots);
    if (stored.id !== firstWorkspaceId) return entered;
    const { telegram, slack, discord } = this.#config;
    return {
      telegram: telegram ?? entered?.telegram,
      slack: slack ?? entered?.slack,
      discord: discord ?? entered?.discord,
    };
  }

  private isFromEnvironment(id: string, messenger: string): boolean {
    const { telegram, slack, discord } = this.#config;
    const bots: Readonly<Record<string, unknown>> = { telegram, slack, discord };
    return id === firstWorkspaceId && bots[messenger] !== undefined;
  }

  private changed(stored: StoredWorkspace, changes: WorkspaceChanges): StoredWorkspace {
    const { name = stored.name } = changes;
    if (this.#store.list().some((other) => other.id !== stored.id && isSameName(other, name))) {
      throw new BridgeError(`There is a workspace “${name}” already.`, "WORKSPACE_NAME");
    }
    let { bots, skills } = stored;
    if (changes.skills !== undefined) {
      const others = new Set(this.#store.list().map(({ id }) => id));
      others.delete(stored.id);
      // One that is deleted has none any more.
      const there = Object.entries(changes.skills).filter(([, from]) => others.has(from));
      skills = Object.fromEntries(there);
    }
    if (changes.bots !== undefined) {
      for (const variable of Object.keys(changes.bots)) {
        const [messenger = ""] = variable.toLowerCase().split("_");
        if (!this.isFromEnvironment(stored.id, messenger)) continue;
        throw new BridgeError("This bot is set in .env: change it there.", "BOT_SET");
      }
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
    const { telegram, slack, discord } = this.messengers(stored) ?? {};
    const entered = this.#store.bots(stored);
    const state = this.stateOf(stored);
    return {
      id,
      name,
      folder: workspaceFolder(this.#config, id),
      state,
      problem: state === "failed" ? problem : entered === undefined ? sealedText : undefined,
      bots: Object.entries({ telegram, slack, discord }).flatMap(([messenger, bot]) =>
        bot === undefined
          ? []
          : [
              {
                messenger,
                isFromEnvironment: this.isFromEnvironment(id, messenger),
                name: workspace?.connected.get(messenger)?.botName,
                problem: workspace?.problems.get(messenger),
              },
            ],
      ),
      variables: withoutSecrets(entered ?? {}),
      skills,
      mcpServers: workspace?.controller.mcpServers,
    };
  }

  private stateOf(stored: StoredWorkspace): WorkspaceView["state"] {
    const { isStarted, problem }: Partial<Run> = this.#runs.get(stored.id) ?? {};
    if (problem !== undefined) return "failed";
    if (!hasBots(stored)) return "idle";
    return isStarted ? "running" : "starting";
  }

  private async isAdmin(person: ProviderReference, id: string): Promise<boolean> {
    const workspace = await this.started(id);
    const channel = workspace?.connected.get(person.provider);
    return (await channel?.isAuthorizedAdmin?.(person)) ?? false;
  }

  /** `/workspace`: in which one the chat is, and for who manages them the others, and how to make one. */
  private async answer(
    id: string,
    name: string,
    person: ProviderReference,
  ): Promise<WorkspaceAnswer> {
    const { provider: messenger } = person;
    const here = `This bot works in “${this.stored(id).name}”.`;
    if (!(await this.manages(person))) {
      return { text: `${here} It has files, accounts and settings of its own.` };
    }
    if (name.length === 0 || messenger !== "telegram") {
      return {
        text: [
          `${here} Each workspace has its own bot, files, accounts and settings:`,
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
    const url = await this.newBotLink(name);
    const maker = (await this.botMaker())?.botName;
    return {
      text: `Press the button and Telegram makes the bot. Its name there is the workspace's, so leave “${name}” as it is. ${maker} sets the workspace up as soon as the bot is there, and writes to you.`,
      button: { label: "Make the bot", kind: "url", url },
    };
  }

  /** Somebody made a bot by a link of ours, or one made so got another token. */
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
      return `“${called}” has the bot @${username} now, but does not work: ${problem}`;
    const isReady = state === "running" ? "is ready" : "is starting";
    return `“${called}” ${isReady}: open @${username} and press Start. It has files, accounts and settings of its own, so sign in to a provider there first.`;
  }
}

/** The first one has the environment's, which the store does not. */
function hasBots({ id, bots }: StoredWorkspace): boolean {
  return id === firstWorkspaceId || bots !== null;
}

function listed({ name, bots, state, problem }: WorkspaceView): string {
  const called = bots.map((bot) => bot.name ?? capitalize(bot.messenger)).join(", ");
  const trouble = state === "failed" ? ` — it does not work: ${problem}` : "";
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
