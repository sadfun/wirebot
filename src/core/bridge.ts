/**
 * The bridge between chats and agents: a message goes to its chat's agent,
 * a Wirebot command is answered here, and any other command goes to the
 * agent as written. Connectors parse commands and say who is the owner;
 * the bridge enforces it.
 */
import type { AvailableCommand } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { Agents } from "../agents/registry.js";
import type { AgentSettings } from "../agents/settings.js";
import { listingText } from "../automations/listing.js";
import type { Schedules } from "../automations/schedules.js";
import type { Delegations } from "../conversation/delegation.js";
import { type ChatMessage, type Conversations, chatBusy } from "../conversation/service.js";
import type { BrowserAuth } from "../miniapp/browser-auth.js";
import { withTimeout } from "../shared/async.js";
import { localTimeZone } from "../shared/environment.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { ArrivalQueue, type Coming } from "./arrivals.js";
import {
  type ConversationAddress,
  type InboundCommand,
  type InboundMessage,
  type Inbox,
  type ProviderReference,
  type Read,
  type Suggestion,
  senderOf,
  type TakeOptions,
} from "./channel.js";
import type { Chats } from "./chats.js";
import { commandText } from "./command-text.js";
import {
  agentCommandName,
  helpText,
  isPrivateCommand,
  isWirebotCommand,
  ownerCommands,
  ownerOnlyText,
  privateChatOnlyText,
  takesBack,
} from "./commands.js";
import { modelCommand, modelSuggestions } from "./model-command.js";
import type { Questions } from "./questions.js";
import { settingsCommand } from "./settings-command.js";
import { isPrivate, type SignIn } from "./sign-in.js";

const introText =
  "👋 Hi, I'm Wirebot, a coding agent on this server. Send me a message and I'll work on it, streaming progress and results back into this chat.";

const noWebAppText =
  "The web app has no public address right now. A quick tunnel that went down is opened again within minutes: try again then. Otherwise set PUBLIC_URL to its HTTPS origin, or WIREBOT_TUNNEL=auto on a host that reaches Cloudflare, and restart Wirebot.";

export interface BridgeOptions {
  readonly conversations: Conversations;
  readonly agents: Agents;
  readonly settings: AgentSettings;
  /** Whether a person is their messenger's owner, who alone runs the owner's commands. */
  readonly isOwner: (person: ProviderReference) => boolean;
  readonly signIn: SignIn;
  readonly schedules: Schedules;
  readonly delegations: Delegations;
  readonly questions: Questions;
  readonly chats: Chats;
  /** The web app's address now: a quick tunnel opened again has another. */
  readonly publicUrl: () => string | undefined;
  readonly browserAuth: BrowserAuth;
  readonly logger: Logger;
}

/** How long a messenger's completion may wait for an agent that has to start first. */
const suggestMs = 1_000;
/** As Wirebot stops, the messages sent just before get this long to be read. */
const lastReadingMs = 5_000;

export class Bridge implements Inbox {
  readonly #options: BridgeOptions;
  readonly #arrivals = new ArrivalQueue(async (message, came) => {
    try {
      await this.receive(message, came);
    } catch (error) {
      await this.report(message, error);
    } finally {
      came.arrival.done();
    }
  });
  /** When a stop waits no longer for what is still being read, in whichever messenger. */
  #leavesAt: number | undefined;

  public constructor(options: BridgeOptions) {
    this.#options = options;
  }

  public async take(chat: string, read: Read, options: TakeOptions = {}): Promise<void> {
    const { conversations, questions } = this.#options;
    const arrival = conversations.arriving(chat);
    const came = { at: new Date(), arrival, asked: questions.openIn(chat) };
    const { turn = chat, isUrgent = false } = options;
    await this.#arrivals.take(came, read, turn, isUrgent);
  }

  public awaits(chat: string, personId: string): boolean {
    return this.#options.questions.openIn(chat).some((open) => open.personId === personId);
  }

  public async settled(): Promise<void> {
    this.#leavesAt ??= Date.now() + lastReadingMs;
    const left = Math.max(0, this.#leavesAt - Date.now());
    await withTimeout(this.#arrivals.settled(), left, "They were not read in time").catch(
      (error: unknown) => {
        this.#options.logger.warn("The last messages were left behind", { error });
      },
    );
  }

  private async receive(message: InboundMessage, came: Coming): Promise<void> {
    const { command, address, sender } = message;
    this.#options.logger.info("Message received", {
      channel: address.channel,
      userId: sender.id,
      userName: sender.displayName,
      conversation: address.key,
      ...(command === undefined ? {} : { command: command.name }),
      chars: message.text.length,
      attachments: message.attachments.length,
    });
    // Noted first: whatever the message is, the chat is one Wirebot has talked in.
    try {
      this.#options.chats.seen(message);
    } catch (error) {
      this.#options.logger.warn("Could not note a chat", { error });
    }
    // Taken back while it was read: a stop or a new session has said so in the chat.
    if (came.arrival.signal.aborted) return;
    if (this.#options.signIn.takeCode(message)) return;
    if (command !== undefined && isWirebotCommand(command.name)) {
      await this.handleCommand(message, command, came);
      return;
    }
    if (command === undefined && this.answersQuestion(message, came)) return;
    await this.sendToAgent(message, came);
  }

  public async suggest(
    address: ConversationAddress,
    command: string,
    typed: string,
  ): Promise<readonly Suggestion[]> {
    const { conversations, agents, logger } = this.#options;
    const wanted = typed.trim().toLowerCase();
    const suggesting = async (): Promise<readonly Suggestion[]> => {
      switch (command) {
        case "model":
          return await modelSuggestions(conversations, agents, address.key, wanted);
        case "readonly":
          return ["on", "off"]
            .filter((state) => state.startsWith(wanted))
            .map((state) => ({ label: state, value: state }));
        case "login":
        case "logout":
          return agents
            .list()
            .filter((agent) => `${agent.id} ${agent.name}`.toLowerCase().includes(wanted))
            .map((agent) => ({ label: agent.name, value: agent.id }));
        case agentCommandName:
          return agentCommands(await conversations.commands(address.key), wanted);
        default:
          return [];
      }
    };
    return await withTimeout(suggesting(), suggestMs, "Too slow.").catch((error: unknown) => {
      logger.debug("Could not complete a command", { command, error });
      return [];
    });
  }

  /**
   * Take a message as the answer to what the chat's agent asked its sender.
   * Written instead of deciding on permissions, it refuses all that are asked,
   * and goes on to the agent as the message it is. It answers none that was
   * asked after it came, as a file still on its way then.
   */
  private answersQuestion(message: InboundMessage, came: Coming): boolean {
    const { address, sender } = message;
    if (address.isGuest) return false;
    const waiting = () =>
      this.#options.questions
        .openIn(address.key)
        .findLast((open) => open.personId === sender.id && came.asked.includes(open));
    let open = waiting();
    if (open === undefined) return false;
    if (open.takes === "instead") {
      for (; open?.takes === "instead"; open = waiting()) open.answer(message);
      return false;
    }
    const { conversations } = this.#options;
    return open.answer(
      message,
      async () => await conversations.words(this.chatMessage(message, came)),
    );
  }

  /** Send a message once its agent is signed in. */
  private async sendToAgent(message: InboundMessage, came: Coming): Promise<void> {
    const conversations = this.#options.conversations;
    const agent = message.address.isGuest
      ? conversations.defaultAgent()
      : conversations.agentOf(message.address.key);
    const { signedIn } = await this.#options.signIn.gate(agent, message);
    if (signedIn === undefined) {
      await this.#options.conversations.send(this.chatMessage(message, came));
      return;
    }
    // The chat may have moved to another agent meanwhile.
    void signedIn
      .then(async (mayGoOn) => {
        if (mayGoOn) await this.sendToAgent(message, came);
      })
      .catch(async (error: unknown) => await this.report(message, error));
  }

  private chatMessage(message: InboundMessage, came: Coming): ChatMessage {
    const { address, sender, responder } = message;
    const guest = address.isGuest;
    // A guest's message acts for nobody: Wirebot's tools give it no schedules and no chat.
    const owner = guest ? undefined : senderOf(message);
    return {
      conversationKey: address.key,
      connector: address.channel,
      sender: sender.displayName,
      text: messageText(message),
      isCommand: message.command !== undefined,
      syntheticText: message.syntheticText === true,
      attachments: message.attachments,
      arrival: came.arrival,
      guest,
      context: { ...message.context, "wirebot.received": receivedAt(message, came.at) },
      invocation: {
        responder,
        asks: this.#options.questions.asking(responder, address.key, owner),
        acknowledge: message.acknowledge,
        owner,
        ownerName: sender.displayName,
        deliveryTarget: guest ? undefined : address.deliveryTarget,
      },
    };
  }

  private async handleCommand(
    message: InboundMessage,
    command: InboundCommand,
    came: Coming,
  ): Promise<void> {
    const { arrival } = came;
    // Nothing of any other command is on its way to an agent, for a stop to end.
    if (!takesBack(command)) arrival.done();
    const isOwner = this.#options.isOwner(senderOf(message));
    if (ownerCommands.has(command.name) && !isOwner) {
      await message.responder.sendText(ownerOnlyText);
      return;
    }
    if (isPrivateCommand(command.name) && !isPrivate(message)) {
      await message.responder.sendText(privateChatOnlyText);
      return;
    }
    const { conversations, delegations, agents, signIn } = this.#options;
    const { address } = message;
    const { key } = address;
    const reply = async (text: string): Promise<void> => await message.responder.sendText(text);
    switch (command.name) {
      case "start":
        await reply(
          `${introText}\n\n${(await signIn.statusLines(message)).join("\n")}\n\n${helpText(address, [], isOwner)}`,
        );
        return;
      case "help":
        await reply(
          helpText(
            address,
            // The agent's own commands, as far as it can tell them now.
            (await conversations.commands(key).catch(() => [])).map((entry) => entry.name),
            isOwner,
          ),
        );
        return;
      case "new": {
        const first = firstMessage(message);
        const startingOver = Promise.all([
          delegations.stopAll(key, true),
          conversations.reset({ conversationKey: key, connector: address.channel }, arrival),
        ]);
        if (first === undefined) {
          arrival.done();
          await startingOver;
          const same = conversations.isReadOnly(key) ? ", read-only as before" : "";
          await reply(`Started a fresh session${same}. What should we work on?`);
          return;
        }
        // Sent right behind the reset, so that whatever is written meanwhile comes after it.
        const said = reply("Starting a fresh session.");
        const sent = this.sendToAgent(first, came);
        sent.catch(() => undefined);
        await Promise.all([
          said,
          startingOver.catch(async (error: unknown) => {
            // The words are not for the session the chat was to leave.
            await conversations.stop(key);
            throw error;
          }),
        ]);
        await sent;
        return;
      }
      case "stop": {
        const stopping = Promise.all([conversations.stop(key, arrival), delegations.stopAll(key)]);
        arrival.done();
        const stops = (await stopping).includes(true);
        await reply(stops ? "Stopping everything that runs here." : "Nothing is running.");
        return;
      }
      case "model":
        await modelCommand(conversations, agents, message, command.args);
        return;
      case "readonly":
        await this.setReadOnly(message, command.args.trim().toLowerCase());
        return;
      case "status":
        await reply(await this.statusText(message));
        return;
      case "schedules":
        await this.listSchedules(message);
        return;
      case "continue":
        await this.continueRun(message, command.args.trim());
        return;
      case "login":
      case "logout":
        await this.signInCommand(message, command);
        return;
      case "web":
        await this.openBrowserApp(message);
        return;
      case "config":
        await this.openSettings(message);
        return;
      case "restart":
        await reply("Restarting the providers once their running turns finish…");
        await conversations.restartAgents();
        await reply("✅ The providers restarted.");
        return;
    }
  }

  /** `/readonly`: the other way than it is, unless told which. */
  private async setReadOnly(message: InboundMessage, wanted: string): Promise<void> {
    const { conversations, delegations, agents } = this.#options;
    const { key, channel: connector } = message.address;
    const command = commandText(message.address, "readonly");
    if (!["", "on", "off"].includes(wanted)) {
      await message.responder.sendText(
        `Send ${command}, or say which: ${command} on, ${command} off.`,
      );
      return;
    }
    const on = wanted === "" ? !conversations.isReadOnly(key) : wanted === "on";
    // A task handed over before may change files, and would go on doing so.
    if (delegations.worksFor(key)) throw chatBusy();
    await conversations.setReadOnly({ conversationKey: key, connector }, on);
    const { name } = agents.get(conversations.agentOf(key));
    await message.responder.sendText(
      on
        ? `🔒 Read-only: ${name} can read files, run commands and search the web, but it can change no file here, not even with sudo, except temporary ones. Send ${command} again to turn it off.`
        : `Read-only is off: ${name} can change files again.`,
    );
  }

  private async signInCommand(message: InboundMessage, command: InboundCommand): Promise<void> {
    const name = command.args.trim().toLowerCase();
    const agents = this.#options.agents.list();
    const agent =
      name.length === 0
        ? this.#options.agents.get(this.#options.conversations.agentOf(message.address.key))
        : this.#options.agents.lookup(name);
    if (agent === undefined) {
      await message.responder.sendText(
        `There is no provider ${command.args.trim()}. Wirebot runs: ${agents.map((candidate) => candidate.id).join(", ")}.`,
      );
      return;
    }
    const signIn = this.#options.signIn;
    await (command.name === "login"
      ? signIn.login(agent.id, message)
      : signIn.logout(agent.id, message));
  }

  private async statusText(message: InboundMessage): Promise<string> {
    const { conversations, signIn } = this.#options;
    const key = message.address.key;
    const agent = this.#options.agents.get(conversations.agentOf(key));
    // The model is the agent's to tell; the rest of the status shows without it.
    const choice = await conversations.modelChoice(key, agent.id).catch(() => undefined);
    const model = choice?.model === undefined ? "" : ` · ${choice.model}`;
    const readOnly = conversations.isReadOnly(key) ? " · read-only" : "";
    return [
      `This chat: ${agent.name}${model}${readOnly}.`,
      "",
      ...(await signIn.statusLines(message)),
    ].join("\n");
  }

  private async listSchedules(message: InboundMessage): Promise<void> {
    const { address, responder } = message;
    const schedules = this.#options.schedules.list();
    await responder.sendText(listingText(schedules, address.key));
  }

  private async continueRun(message: InboundMessage, runId: string): Promise<void> {
    if (runId.length === 0) {
      await message.responder.sendText(
        "To go on with a scheduled run, press “Continue this run” under its message.",
      );
      return;
    }
    const { conversations } = this.#options;
    const { key } = message.address;
    const before = conversations.isReadOnly(key);
    const result = await this.#options.schedules.continueRun(messageConversation(message), runId);
    const now = conversations.isReadOnly(key);
    const rights = now ? " It is read-only." : " It is not read-only: it can change files.";
    await message.responder.sendText(
      result.changed
        ? `Continuing “${result.automationName}”: your next messages go to its session, which knows what was said here too.${now === before ? "" : rights}`
        : `“${result.automationName}” is already this chat's session.`,
    );
  }

  /** The web app's settings, or the same ones asked for in the chat while it has no address. */
  private async openSettings(message: InboundMessage): Promise<void> {
    const publicUrl = this.#options.publicUrl();
    if (publicUrl === undefined) {
      await settingsCommand(this.#options.settings, message);
      return;
    }
    if (message.address.channel !== "telegram") {
      await this.openBrowserApp(message);
      return;
    }
    await message.responder.sendText("Open the Mini App to change Wirebot's settings.", {
      button: { label: "Open settings", kind: "webApp", url: `${publicUrl}/miniapp` },
    });
  }

  private async openBrowserApp(message: InboundMessage): Promise<void> {
    const { browserAuth } = this.#options;
    const publicUrl = this.#options.publicUrl();
    if (publicUrl === undefined) {
      await message.responder.sendText(noWebAppText);
      return;
    }
    const deliveryTarget = message.address.deliveryTarget;
    if (deliveryTarget === undefined) {
      await message.responder.sendText("This messenger does not support browser sign-in yet.");
      return;
    }
    const token = await browserAuth.issue({
      owner: senderOf(message),
      conversation: messageConversation(message),
      deliveryTarget,
    });
    // Fragments are left out of HTTP requests, link previews included.
    await message.responder.sendText(
      "Sign in to Wirebot in your browser. This private link works once and expires in 5 minutes. Your browser session lasts 12 hours.",
      {
        button: { label: "Open Wirebot", kind: "url", url: `${publicUrl}/app#login=${token}` },
        isPrivate: true,
      },
    );
  }

  /** Say what went wrong, unless the reply already did. */
  private async report(message: InboundMessage, error: unknown): Promise<void> {
    if (error instanceof BridgeError && error.code === "REPORTED") return;
    this.#options.logger.error("Bridge command failed", error, {
      channel: message.address.channel,
      conversation: message.address.key,
    });
    await message.responder.sendText(`Error: ${errorMessage(error)}`).catch(() => undefined);
  }
}

/** What came with a command, as the message it is; undefined when nothing did. */
function firstMessage(message: InboundMessage): InboundMessage | undefined {
  const { command: _command, ...rest } = message;
  // At the start of a line, not always of the text: a forwarded one says first whose it was.
  const text = message.text.replace(/^[/!]new\S*\s*/imu, "").trim();
  if (text.length > 0) return { ...rest, text };
  if (message.attachments.length === 0) return undefined;
  const files = message.attachments.map(({ description }) => `[Attached: ${description}]`);
  return { ...rest, text: files.join("\n"), syntheticText: true };
}

/** What the agent is sent: the message, or an agent command as the user wrote it. */
function messageText(message: InboundMessage): string {
  const command = message.command;
  if (command === undefined) return message.text;
  return `/${command.name}${command.args.length === 0 ? "" : ` ${command.args}`}`;
}

/** When a message came, for work it asks for later, and from whom where there are others. */
function receivedAt(message: InboundMessage, now: Date): string {
  const from = message.address.isPrivate ? "" : `From ${message.sender.displayName}. `;
  // A schedule's clock is this computer's.
  return `${from}Received at ${now.toISOString()}. This computer's time zone, which schedules use unless given another, is ${localTimeZone()}.`;
}

/** The provider's own commands that a typed one may mean; Wirebot's are completed by themselves. */
function agentCommands(
  commands: readonly AvailableCommand[],
  typed: string,
): readonly Suggestion[] {
  const wanted = typed.replace(/^\//u, "");
  return commands
    .filter(({ name }) => !isWirebotCommand(name) && name.toLowerCase().includes(wanted))
    .toSorted((left, right) => rank(left, wanted) - rank(right, wanted))
    .map(({ name, description }) => ({
      label: description.length === 0 ? `/${name}` : `/${name} — ${description}`,
      value: name,
    }));
}

/** Those that begin as typed go first. */
function rank(command: AvailableCommand, typed: string): number {
  return command.name.toLowerCase().startsWith(typed) ? 0 : 1;
}

function messageConversation(message: InboundMessage): ProviderReference {
  return { provider: message.address.channel, resource: "conversation", id: message.address.key };
}
