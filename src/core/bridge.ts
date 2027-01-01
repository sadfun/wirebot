/**
 * The bridge between chats and agents: a message goes to its chat's agent,
 * a Wirebot command is answered here, and any other command goes to the
 * agent as written. Connectors parse commands and bring those alone who are
 * let in; what is the owner's alone, the bridge keeps to them.
 */
import type { AvailableCommand } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { Agents } from "../agents/registry.js";
import { listingText } from "../automations/listing.js";
import type { Schedules } from "../automations/schedules.js";
import type { Delegations } from "../conversation/delegation.js";
import { type ChatMessage, type Conversations, chatBusy } from "../conversation/service.js";
import type { BrowserAuth } from "../miniapp/browser-auth.js";
import { withTimeout } from "../shared/async.js";
import { localTimeZone } from "../shared/environment.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import type { Access } from "./access.js";
import type {
  Arrival,
  ConversationAddress,
  InboundCommand,
  InboundMessage,
  Inbox,
  ProviderReference,
  Suggestion,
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
import { isPrivate, type SignIn } from "./sign-in.js";

const introText =
  "👋 Hi, I'm Wirebot, a coding agent on this server. Send me a message and I'll work on it, streaming progress and results back into this chat.";

const noWebAppText =
  "The web app has no public address right now. A quick tunnel that went down is opened again within minutes: try again then. Otherwise set PUBLIC_URL to its HTTPS origin, or WIREBOT_TUNNEL=auto on a host that reaches Cloudflare, and restart Wirebot.";

export interface BridgeOptions {
  readonly conversations: Conversations;
  readonly agents: Agents;
  readonly signIn: SignIn;
  readonly schedules: Schedules;
  readonly delegations: Delegations;
  readonly questions: Questions;
  readonly chats: Chats;
  readonly access: Access;
  /** The web app's address now: a quick tunnel opened again has another. */
  readonly publicUrl: () => string | undefined;
  readonly browserAuth: BrowserAuth;
  readonly logger: Logger;
}

/** How long a messenger's completion may wait for an agent that has to start first. */
const suggestMs = 1_000;

export class Bridge implements Inbox {
  readonly #options: BridgeOptions;

  public constructor(options: BridgeOptions) {
    this.#options = options;
  }

  public arriving(chat: string): Arrival {
    return this.#options.conversations.arriving(chat);
  }

  public async received(message: InboundMessage): Promise<void> {
    const arrival = message.arrival ?? this.arriving(message.address.key);
    try {
      await this.receive({ ...message, arrival }, new Date());
    } catch (error) {
      await this.report(message, error);
    } finally {
      arrival.done();
    }
  }

  private async receive(message: InboundMessage, received: Date): Promise<void> {
    const { command } = message;
    // Noted first: whatever the message is, the chat is one Wirebot has talked in.
    try {
      this.#options.chats.seen(message);
    } catch (error) {
      this.#options.logger.warn("Could not note a chat", { error });
    }
    // Taken back while it was read: a stop or a new session has said so in the chat.
    if (message.arrival?.signal.aborted === true) return;
    if (this.#options.signIn.takeCode(message)) return;
    if (command !== undefined && isWirebotCommand(command.name)) {
      await this.handleCommand(message, command, received);
      return;
    }
    if (command === undefined && this.answersQuestion(message, received)) return;
    await this.sendToAgent(message, received);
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
   * and goes on to the agent as the message it is.
   */
  private answersQuestion(message: InboundMessage, received: Date): boolean {
    if (message.address.isGuest) return false;
    const waiting = () =>
      this.#options.questions.waiting(message.address.key, messageOwner(message));
    let open = waiting();
    if (open === undefined) return false;
    if (open.takes === "instead") {
      for (; open?.takes === "instead"; open = waiting()) open.answer(message);
      return false;
    }
    const { conversations } = this.#options;
    return open.answer(
      message,
      async () => await conversations.words(this.chatMessage(message, received)),
    );
  }

  /** Send a message once its agent is signed in. */
  private async sendToAgent(message: InboundMessage, received: Date): Promise<void> {
    const conversations = this.#options.conversations;
    const agent = message.address.isGuest
      ? conversations.defaultAgent()
      : conversations.agentOf(message.address.key);
    const gate = await this.#options.signIn.gate(agent, message);
    if (gate.state === "ready") await this.send(message, received);
    if (gate.state !== "signing-in") return;
    // Sent as it came: the chat may have moved to another agent meanwhile.
    const { arrival: _arrival, ...sent } = message;
    void gate.signedIn
      .then(async (signedIn) => {
        if (signedIn) await this.sendToAgent(sent, received);
      })
      .catch(async (error: unknown) => await this.report(message, error));
  }

  private async send(message: InboundMessage, received: Date): Promise<void> {
    await this.#options.conversations.send(this.chatMessage(message, received));
  }

  private chatMessage(message: InboundMessage, received: Date): ChatMessage {
    const { address, sender, responder } = message;
    const guest = address.isGuest;
    // A guest's message acts for nobody: Wirebot's tools give it no schedules and no chat.
    const owner = guest ? undefined : messageOwner(message);
    return {
      conversationKey: address.key,
      connector: address.channel,
      sender: sender.displayName,
      text: messageText(message),
      isCommand: message.command !== undefined,
      syntheticText: message.syntheticText === true,
      attachments: message.attachments,
      arrival: message.arrival,
      guest,
      context: { ...message.context, "wirebot.received": receivedAt(message, received) },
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
    received: Date,
  ): Promise<void> {
    // Nothing of any other command is on its way to an agent, for a stop to end.
    if (!takesBack(command)) message.arrival?.done();
    const isOwner = this.#options.access.isOwner(messageOwner(message));
    if (ownerCommands.has(command.name) && !isOwner) {
      await message.responder.sendText(this.ownerOnly(message));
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
          conversations.reset(
            { conversationKey: key, connector: address.channel },
            message.arrival,
          ),
        ]);
        if (first === undefined) {
          message.arrival?.done();
          await startingOver;
          const same = conversations.isReadOnly(key) ? ", read-only as before" : "";
          await reply(`Started a fresh session${same}. What should we work on?`);
          return;
        }
        // Sent right behind the reset, so that whatever is written meanwhile comes after it.
        const said = reply("Starting a fresh session.");
        const sent = this.sendToAgent(first, received);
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
        const stopping = Promise.all([
          conversations.stop(key, message.arrival),
          delegations.stopAll(key),
        ]);
        message.arrival?.done();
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

  /** Why a command of the owner's is refused; where nobody is the owner yet, how to become it. */
  private ownerOnly({ address, sender }: InboundMessage): string {
    if (this.#options.access.ownerOf(address.channel) !== undefined) return ownerOnlyText;
    const variable = `${address.channel.toUpperCase()}_OWNER_ID`;
    return `Nobody is this Wirebot's owner here yet, and only its owner can do this. To be it, set ${variable}=${sender.id} in Wirebot's .env and restart it.`;
  }

  private async openSettings(message: InboundMessage): Promise<void> {
    if (message.address.channel !== "telegram") {
      await this.openBrowserApp(message);
      return;
    }
    await message.responder.sendText(
      this.#options.publicUrl() === undefined
        ? noWebAppText
        : "Open the settings with the Settings button beside the message field.",
    );
  }

  /** Give the owner a link that signs a browser in, where no agent can read it. */
  private async openBrowserApp(message: InboundMessage): Promise<void> {
    const { address, responder } = message;
    const publicUrl = this.#options.publicUrl();
    if (publicUrl === undefined) {
      await responder.sendText(noWebAppText);
      return;
    }
    const { deliveryTarget } = address;
    if (responder.tellAlone === undefined || deliveryTarget === undefined) {
      await responder.sendText(linkElsewhereText(address));
      return;
    }
    const token = this.#options.browserAuth.issue({
      owner: messageOwner(message),
      conversation: messageConversation(message),
      deliveryTarget,
    });
    // Fragments are left out of HTTP requests, link previews included.
    await responder.tellAlone(
      "Sign in to Wirebot in your browser. Only you see this link. It works once and expires in 5 minutes. Your browser session lasts 12 hours.",
      { button: { label: "Open Wirebot", url: `${publicUrl}/app#login=${token}` } },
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

/**
 * Where to get a link that signs a browser in, when it cannot be given in the
 * chat: a message there is open to the agents, who read it as the bot.
 */
function linkElsewhereText(address: ConversationAddress): string {
  return address.channel === "telegram"
    ? "Open the settings with the Settings button beside the message field. From there, “Open in a browser” signs your browser in."
    : `Pick ${commandText(address, "web")} from the menu of commands: its answer is for your eyes alone, and a message here is not.`;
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

function messageOwner(message: InboundMessage): ProviderReference {
  return { provider: message.address.channel, resource: "user", id: message.sender.id };
}

function messageConversation(message: InboundMessage): ProviderReference {
  return { provider: message.address.channel, resource: "conversation", id: message.address.key };
}
