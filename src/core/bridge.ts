/**
 * The bridge between chats and agents: a message goes to its chat's agent,
 * a Wirebot command is answered here, and any other command goes to the
 * agent as written. Connectors parse commands and decide who is an admin;
 * the bridge enforces it.
 */
import type { Agents } from "../agents/registry.js";
import type { ScheduledRunsEngine } from "../automations/engine.js";
import type { Conversations } from "../conversation/service.js";
import type { BrowserAuth } from "../miniapp/browser-auth.js";
import { localTimeZone } from "../shared/environment.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import {
  channelTraits,
  type InboundCommand,
  type InboundMessage,
  type MessageHandler,
  type ProviderReference,
} from "./channel.js";
import type { Chats } from "./chats.js";
import {
  commandText,
  helpText,
  instanceAdminCommands,
  instanceAdminOnlyText,
  isWirebotCommand,
} from "./commands.js";
import { modelCommand } from "./model-command.js";
import { isPrivate, type SignIn } from "./sign-in.js";

const introText =
  "👋 Hi, I'm Wirebot, a coding agent on this server. Send me a message and I'll work on it, streaming progress and results back into this chat.";

export interface BridgeOptions {
  readonly conversations: Conversations;
  readonly agents: Agents;
  readonly signIn: SignIn;
  readonly scheduledRuns: ScheduledRunsEngine;
  readonly chats: Chats;
  readonly publicUrl: string | undefined;
  readonly browserAuth?: BrowserAuth | undefined;
  readonly logger: Logger;
}

export class Bridge {
  readonly #options: BridgeOptions;

  public readonly handleMessage: MessageHandler = async (message) => {
    const received = new Date();
    // Noted first: whatever the message is, the chat is one an agent can write to.
    await this.#options.chats.seen(message).catch((error: unknown) => {
      this.#options.logger.warn("Could not note a chat", { error });
    });
    try {
      if (this.#options.signIn.takeCode(message)) return;
      const command = message.command;
      if (command !== undefined && isWirebotCommand(command.name)) {
        await this.handleCommand(message, command);
        return;
      }
      await this.sendToAgent(message, received);
    } catch (error) {
      await this.report(message, error);
    }
  };

  public constructor(options: BridgeOptions) {
    this.#options = options;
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
    void gate.signedIn
      .then(async (signedIn) => {
        if (signedIn) await this.sendToAgent(message, received);
      })
      .catch(async (error: unknown) => await this.report(message, error));
  }

  private async send(message: InboundMessage, received: Date): Promise<void> {
    const guest = message.address.isGuest;
    // A guest's message acts for nobody: Wirebot's tools give it no schedules and no chat.
    const owner = guest ? undefined : messageOwner(message);
    await this.#options.conversations.send({
      conversationKey: message.address.key,
      connector: message.address.channel,
      text: messageText(message),
      syntheticText: message.syntheticText === true,
      attachments: message.attachments,
      guest,
      // A command goes alone: the agents read it only as the prompt's one block.
      context:
        message.command === undefined
          ? { ...message.context, "wirebot.received": receivedAt(received) }
          : message.context,
      invocation: {
        responder: message.responder,
        react: message.react,
        owner,
        deliveryTarget: guest ? undefined : message.address.deliveryTarget,
      },
    });
  }

  private async handleCommand(message: InboundMessage, command: InboundCommand): Promise<void> {
    if (instanceAdminCommands.has(command.name) && !message.isAdmin) {
      await message.responder.sendText(instanceAdminOnlyText);
      return;
    }
    const { conversations, agents, signIn } = this.#options;
    const key = message.address.key;
    const channel = message.address.channel;
    const reply = async (text: string): Promise<void> => await message.responder.sendText(text);
    switch (command.name) {
      case "start":
        await reply(
          `${introText}\n\n${(await signIn.statusLines(message)).join("\n")}\n\n${helpText(channel, [])}`,
        );
        return;
      case "help":
        await reply(
          helpText(
            channel,
            // The agent's own commands, as far as it can tell them now.
            (await conversations.commands(key).catch(() => [])).map((entry) => entry.name),
          ),
        );
        return;
      case "new":
        await conversations.reset({ conversationKey: key, connector: channel });
        await reply(
          channelTraits(channel).restartCarriesHistory
            ? "Started a fresh session. Your next message carries this conversation's earlier messages as context. What should we work on?"
            : "Started a fresh session. What should we work on?",
        );
        return;
      case "back": {
        const previous = await conversations.back({ conversationKey: key, connector: channel });
        await reply(
          previous === undefined
            ? "There is no previous session in this conversation."
            : `Returned to the previous session, with ${agents.find(previous.agent)?.name ?? previous.agent}.`,
        );
        return;
      }
      case "stop":
        await reply(
          (await conversations.stop(key)) ? "Stopping the current turn." : "Nothing is running.",
        );
        return;
      case "model":
        await modelCommand(conversations, agents, message, command.args);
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
        if (!(await this.requirePrivateChat(message))) return;
        await reply("Restarting the providers once their running turns finish…");
        await conversations.restartAgents();
        await reply("✅ The providers restarted.");
        return;
    }
  }

  private async signInCommand(message: InboundMessage, command: InboundCommand): Promise<void> {
    if (!(await this.requirePrivateChat(message))) return;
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
    return [`This chat: ${agent.name}${model}.`, "", ...(await signIn.statusLines(message))].join(
      "\n",
    );
  }

  private async listSchedules(message: InboundMessage): Promise<void> {
    const automations = this.#options.scheduledRuns.listForConversation(
      messageOwner(message),
      messageConversation(message),
    );
    if (automations.length === 0) {
      await message.responder.sendText(
        "No scheduled runs yet. Ask me something like “check the build every weekday at 9”.",
      );
      return;
    }
    await message.responder.sendText(
      automations
        .map(
          (automation) =>
            `${automation.status === "active" ? "▶️" : "⏸"} ${automation.name}\n${automation.kind} · ${automation.schedule.rrule}\nNext: ${automation.nextRunAt ?? "not scheduled"}${automation.deferralReason === null ? "" : `\nReason: ${automation.deferralReason}`}\nID: ${automation.id}`,
        )
        .join("\n\n"),
    );
  }

  private async continueRun(message: InboundMessage, runId: string): Promise<void> {
    if (runId.length === 0) {
      await message.responder.sendText("This scheduled-run link is incomplete.");
      return;
    }
    const result = await this.#options.scheduledRuns.continueRun(
      messageOwner(message),
      messageConversation(message),
      runId,
    );
    await message.responder.sendText(
      result.changed
        ? `Continuing “${result.automationName}”. Your next messages go to its session. Send ${commandText(message.address.channel, "back")} to return.`
        : `“${result.automationName}” is already this chat's session.`,
    );
  }

  private async openSettings(message: InboundMessage): Promise<void> {
    if (message.address.channel !== "telegram") {
      await this.openBrowserApp(message);
      return;
    }
    if (!(await this.requirePrivateChat(message))) return;
    const publicUrl = this.#options.publicUrl;
    if (publicUrl === undefined) {
      await message.responder.sendText(
        "The settings Mini App is disabled. Set PUBLIC_URL to its public HTTPS origin, or leave WIREBOT_TUNNEL=auto and restart with network access for an automatic quick tunnel.",
      );
      return;
    }
    await message.responder.sendText("Open the Mini App to change Wirebot's settings.", {
      button: { label: "Open settings", kind: "webApp", url: `${publicUrl}/miniapp` },
    });
  }

  private async openBrowserApp(message: InboundMessage): Promise<void> {
    if (!(await this.requirePrivateChat(message))) return;
    const { publicUrl, browserAuth } = this.#options;
    if (publicUrl === undefined || browserAuth === undefined) {
      await message.responder.sendText(
        "Browser sign-in needs a public URL. Set PUBLIC_URL to your HTTPS origin, or enable WIREBOT_TUNNEL=auto and restart.",
      );
      return;
    }
    const deliveryTarget = message.address.deliveryTarget;
    if (deliveryTarget === undefined) {
      await message.responder.sendText("This messenger does not support browser sign-in yet.");
      return;
    }
    const token = await browserAuth.issue({
      owner: messageOwner(message),
      conversation: messageConversation(message),
      deliveryTarget,
    });
    // Fragments are left out of HTTP requests, link previews included.
    await message.responder.sendText(
      "Sign in to Wirebot in your browser. This private link works once and expires in 5 minutes. Your browser session lasts 12 hours.",
      { button: { label: "Open Wirebot", kind: "url", url: `${publicUrl}/app#login=${token}` } },
    );
  }

  private async requirePrivateChat(message: InboundMessage): Promise<boolean> {
    if (isPrivate(message)) return true;
    await message.responder.sendText("This command is available in a private bot chat only.");
    return false;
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

/** What the agent is sent: the message, or an agent command as the user wrote it. */
function messageText(message: InboundMessage): string {
  const command = message.command;
  if (command === undefined) return message.text;
  return `/${command.name}${command.args.length === 0 ? "" : ` ${command.args}`}`;
}

/** When a message came, for work it asks for later; a schedule's clock is this computer's. */
function receivedAt(now: Date): string {
  return `Received at ${now.toISOString()}. This computer's time zone, which schedules use unless given another, is ${localTimeZone()}.`;
}

function messageOwner(message: InboundMessage): ProviderReference {
  return { provider: message.address.channel, resource: "user", id: message.sender.id };
}

function messageConversation(message: InboundMessage): ProviderReference {
  return { provider: message.address.channel, resource: "conversation", id: message.address.key };
}
