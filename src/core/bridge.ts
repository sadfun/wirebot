import type { ScheduledRunsEngine } from "../automations/engine.js";
import type { CodexRuntimeStatus } from "../codex/runtime-service.js";
import type { CodexService } from "../codex/service.js";
import type { Account } from "../generated/codex/v2/Account.js";
import type { AccountLoginCompletedNotification } from "../generated/codex/v2/AccountLoginCompletedNotification.js";
import type { GetAccountResponse } from "../generated/codex/v2/GetAccountResponse.js";
import type { LoginAccountResponse } from "../generated/codex/v2/LoginAccountResponse.js";
import type { BrowserAuth } from "../miniapp/browser-auth.js";
import { BridgeError, errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import {
  channelTraits,
  type InboundCommand,
  type InboundMessage,
  type MessageHandler,
  type MessageResponder,
  type ProviderReference,
} from "./channel.js";

const introText =
  "👋 Hi, I'm Wirebot. Send me a message and I'll hand it to Codex, then stream progress and results back into this chat.";

/**
 * The single source for the user-facing command list: /help and the Telegram
 * command menu both derive from it. /continue stays hidden on purpose.
 */
export const botCommands: readonly {
  readonly command: string;
  readonly menuDescription: string;
  readonly help: string;
}[] = [
  { command: "start", menuDescription: "Set up Wirebot", help: "show setup and sign-in help" },
  { command: "new", menuDescription: "Start a new Codex task", help: "start a fresh Codex task" },
  {
    command: "back",
    menuDescription: "Return to the previous Codex task",
    help: "return to the previous Codex task",
  },
  { command: "stop", menuDescription: "Stop the running turn", help: "stop the current turn" },
  {
    command: "compact",
    menuDescription: "Compact Codex context",
    help: "summarize earlier context and free space",
  },
  { command: "schedules", menuDescription: "List scheduled runs", help: "list scheduled runs" },
  {
    command: "status",
    menuDescription: "Show Codex status",
    help: "check Codex and sign-in status",
  },
  { command: "login", menuDescription: "Sign in to Codex", help: "sign in to ChatGPT" },
  { command: "logout", menuDescription: "Sign out of Codex", help: "sign out" },
  {
    command: "web",
    menuDescription: "Open Wirebot in a browser",
    help: "get a temporary browser sign-in link",
  },
  { command: "config", menuDescription: "Open Codex settings", help: "open Codex settings" },
  {
    command: "reload",
    menuDescription: "Reload Codex resources",
    help: "reload Codex config, MCP servers, and skills",
  },
  {
    command: "restart",
    menuDescription: "Restart the Codex app-server",
    help: "safely restart the Codex app-server",
  },
  { command: "help", menuDescription: "Show commands", help: "show this help" },
];

/** Commands that act on one conversation rather than the whole Wirebot instance. */
export const conversationScopedCommands: ReadonlySet<string> = new Set([
  "new",
  "back",
  "stop",
  "compact",
  "schedules",
  // Internal action used by scheduled-run notification buttons.
  "continue",
]);

/** Commands that change shared instance state and require provider-admin gating. */
export const instanceAdminCommands: ReadonlySet<string> = new Set([
  "config",
  "web",
  "login",
  "logout",
  "reload",
  "restart",
]);

/** Denial for instance-admin commands; connectors reuse it where they intercept /config. */
export const instanceAdminOnlyText =
  "This command changes Wirebot for everyone using it and is limited to its admins.";

function helpText(channel: string): string {
  return [
    "Send me a message to work with Codex in this conversation.",
    "",
    ...botCommands.map((entry) => `${commandText(channel, entry.command)} — ${entry.help}`),
  ].join("\n");
}

function readyText(channel: string): string {
  return `Try something like "explain what this project does", or send ${commandText(channel, "help")} for all commands.`;
}

const loginCodeTtl = 15 * 60 * 1_000;

type SignInDecision = "ready" | "deferred" | "rejected";

export interface CodexRuntimeCommand {
  status(): CodexRuntimeStatus;
  reload(): Promise<unknown>;
  restart(): Promise<unknown>;
}

interface PendingLogin {
  readonly responder: MessageResponder;
  readonly timer: NodeJS.Timeout;
  readonly channel: string;
  /** Message that arrived before sign-in; replayed once login completes. */
  readonly resume?: InboundMessage;
}

export class CodexBridge {
  readonly #codex: CodexService;
  readonly #browserAuth: BrowserAuth | undefined;
  readonly #publicUrl: string | undefined;
  readonly #logger: Logger;
  readonly #runtimeCommand: CodexRuntimeCommand;
  readonly #scheduledRuns: ScheduledRunsEngine;
  readonly #pendingLogins = new Map<string, PendingLogin>();
  #signedInConfirmed = false;

  public readonly handleMessage: MessageHandler = async (message) => {
    let deferred = false;
    try {
      // Command parsing is owned by the channel; the bridge trusts message.command.
      const command = message.command;
      if (command === undefined) {
        const signIn = await this.ensureSignedIn(message);
        if (signIn !== "ready") {
          deferred = signIn === "deferred";
          return;
        }
        await this.runUserTurn(message);
        return;
      }
      await this.handleCommand(message, command);
    } catch (error) {
      this.#logger.error("Bridge command failed", error, {
        channel: message.address.channel,
        conversation: message.address.key,
      });
      await message.responder.sendText(`Codex error: ${errorMessage(error)}`);
    } finally {
      if (!deferred) await this.disposeMessage(message);
    }
  };

  public constructor(
    codex: CodexService,
    publicUrl: string | undefined,
    logger: Logger,
    runtimeCommand: CodexRuntimeCommand,
    scheduledRuns: ScheduledRunsEngine,
    browserAuth?: BrowserAuth,
  ) {
    this.#codex = codex;
    this.#publicUrl = publicUrl;
    this.#browserAuth = browserAuth;
    this.#logger = logger;
    this.#runtimeCommand = runtimeCommand;
    this.#scheduledRuns = scheduledRuns;
    codex.onLoginCompleted((notification) => {
      void this.handleLoginCompleted(notification);
    });
  }

  private async runUserTurn(message: InboundMessage): Promise<void> {
    if (message.address.isGuest) {
      await this.#codex.runTurn(
        message.address.key,
        message.address.channel,
        message.text,
        message.responder,
        true,
        message.attachments,
        {},
        message.syntheticText === true,
      );
      return;
    }
    const owner = messageOwner(message);
    const additionalContext = await this.#scheduledRuns.contextForReply(
      message.replyTo,
      owner,
      messageConversation(message),
    );
    await this.#codex.runTurn(
      message.address.key,
      message.address.channel,
      message.text,
      message.responder,
      false,
      message.attachments,
      {
        owner,
        ...(message.react === undefined ? {} : { reactToMessage: message.react }),
        ...(message.address.deliveryTarget === undefined
          ? {}
          : { deliveryTarget: message.address.deliveryTarget }),
        ...(additionalContext === undefined ? {} : { additionalContext }),
      },
      message.syntheticText === true,
    );
  }

  private async handleCommand(message: InboundMessage, command: InboundCommand): Promise<void> {
    if (instanceAdminCommands.has(command.name) && !message.isAdmin) {
      await message.responder.sendText(instanceAdminOnlyText);
      return;
    }
    switch (command.name) {
      case "start":
        await this.handleStart(message);
        return;
      case "help":
        await message.responder.sendText(helpText(message.address.channel));
        return;
      case "new":
        await this.#codex.resetConversation(message.address.key);
        await message.responder.sendText(
          channelTraits(message.address.channel).restartCarriesHistory
            ? "Started a fresh Codex task. Your next message will carry this conversation's earlier messages as context, without the previous task's memory. What should we work on?"
            : "Started a fresh Codex task. What should we work on?",
        );
        return;
      case "back": {
        const threadId = await this.#codex.activatePreviousConversationThread(
          message.address.key,
          message.address.channel,
        );
        await message.responder.sendText(
          threadId === undefined
            ? "There is no previous Codex task in this conversation."
            : "Returned to the previous Codex task.",
        );
        return;
      }
      case "stop": {
        const stopped = await this.#codex.interrupt(message.address.key);
        await message.responder.sendText(
          stopped ? "Stopping the current turn." : "Nothing is running.",
        );
        return;
      }
      case "compact": {
        const compacted = await this.#codex.compactConversation(
          message.address.key,
          message.address.channel,
          message.responder,
          {
            owner: messageOwner(message),
            ...(message.address.deliveryTarget === undefined
              ? {}
              : { deliveryTarget: message.address.deliveryTarget }),
          },
        );
        if (!compacted) {
          await message.responder.sendText("There is no Codex task to compact.");
        }
        return;
      }
      case "status":
        await message.responder.sendText(await this.statusText(message));
        return;
      case "schedules":
        await this.handleSchedules(message);
        return;
      case "continue":
        await this.handleContinueRun(message, command.args);
        return;
      case "login": {
        if (!(await this.requirePrivateChat(message))) return;
        const account = (await this.#codex.account().catch(() => undefined))?.account;
        if (account !== undefined && account !== null) {
          await message.responder.sendText(
            `You're already ${accountSummary(account)}. Send ${commandText(message.address.channel, "logout")} first if you want to switch accounts.`,
          );
          return;
        }
        await this.sendLogin(
          message.responder,
          await this.#codex.startDeviceLogin(),
          message.address.channel,
        );
        return;
      }
      case "logout":
        if (!(await this.requirePrivateChat(message))) return;
        await this.#codex.logout();
        this.#signedInConfirmed = false;
        await message.responder.sendText(
          `Signed out of Codex. Send ${commandText(message.address.channel, "login")} whenever you want back in.`,
        );
        return;
      case "web":
        await this.openBrowserApp(message);
        return;
      case "config":
        if (message.address.channel !== "telegram") {
          await this.openBrowserApp(message);
          return;
        }
        if (!(await this.requirePrivateChat(message))) return;
        if (this.#publicUrl === undefined) {
          await message.responder.sendText(
            "The settings Mini App is disabled. Set PUBLIC_URL to its public HTTPS origin, or leave WIREBOT_TUNNEL=auto and restart with network access for an automatic quick tunnel.",
          );
          return;
        }
        await message.responder.sendText("Open the Mini App to edit Codex settings.", {
          button: {
            label: "Open settings",
            kind: "webApp",
            url: `${this.#publicUrl}/miniapp`,
          },
        });
        return;
      case "reload":
        if (!(await this.requirePrivateChat(message))) return;
        await this.handleRuntimeCommand(message, "reload");
        return;
      case "restart":
        if (!(await this.requirePrivateChat(message))) return;
        await this.handleRuntimeCommand(message, "restart");
        return;
      default:
        await message.responder.sendText(
          `Unknown command ${commandText(message.address.channel, command.name)}.\n\n${helpText(message.address.channel)}`,
        );
    }
  }

  private async openBrowserApp(message: InboundMessage): Promise<void> {
    if (!(await this.requirePrivateChat(message))) return;
    if (this.#publicUrl === undefined || this.#browserAuth === undefined) {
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
    const token = await this.#browserAuth.issue({
      owner: messageOwner(message),
      conversation: messageConversation(message),
      deliveryTarget,
    });
    // Fragments are omitted from HTTP requests, including preview fetches.
    const url = `${this.#publicUrl}/app#login=${token}`;
    await message.responder.sendText(
      "Sign in to Wirebot in your browser. This private link works once and expires in 5 minutes. Your browser session lasts 12 hours.",
      {
        button: { label: "Open Wirebot", kind: "url", url },
      },
    );
  }

  private async handleSchedules(message: InboundMessage): Promise<void> {
    const automations = this.#scheduledRuns.listForConversation(
      messageOwner(message),
      messageConversation(message),
    );
    if (automations.length === 0) {
      await message.responder.sendText(
        "No scheduled runs yet. Ask Codex something like “check the build every weekday at 9”.",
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

  private async handleContinueRun(message: InboundMessage, runId: string): Promise<void> {
    if (runId.trim().length === 0) {
      await message.responder.sendText("This scheduled-run link is incomplete.");
      return;
    }
    const result = await this.#scheduledRuns.continueRun(
      messageOwner(message),
      messageConversation(message),
      runId.trim(),
    );
    await message.responder.sendText(
      result.changed
        ? `Continuing “${result.automationName}”. Subsequent messages will use that Codex thread. Send ${commandText(message.address.channel, "back")} to return.`
        : `“${result.automationName}” is already the active Codex thread.`,
    );
  }

  private async handleRuntimeCommand(
    message: InboundMessage,
    action: "reload" | "restart",
  ): Promise<void> {
    const runtime = this.#runtimeCommand;
    await message.responder.sendText(
      action === "reload"
        ? "Applying Codex config, MCP servers, and skills…"
        : "Safely restarting the Codex app-server…",
    );
    if (action === "reload") await runtime.reload();
    else await runtime.restart();
    const status = runtimeStatusSummary(runtime.status());
    await message.responder.sendText(
      action === "reload"
        ? status.degraded
          ? `Reload finished with warnings: ${status.detail}`
          : "✅ Config and skills refreshed. MCP changes will be active on the next turn."
        : status.degraded
          ? `Restart needs attention: ${status.detail}`
          : "✅ Codex restarted and is ready.",
    );
  }

  private async handleStart(message: InboundMessage): Promise<void> {
    const status = await this.#codex.account().catch(() => undefined);
    if (status === undefined) {
      await message.responder.sendText(`${introText}\n\n${helpText(message.address.channel)}`);
      return;
    }
    if (!needsLogin(status)) {
      const account = status.account;
      const readyLine =
        account === null
          ? "✅ No sign-in needed with this configuration — you're ready to go."
          : `✅ You're ${accountSummary(account)} — ready to go.`;
      await message.responder.sendText(
        `${introText}\n\n${readyLine}\n\n${readyText(message.address.channel)}`,
      );
      return;
    }
    if (!isPrivate(message)) {
      await message.responder.sendText(
        `${introText}\n\nTo get set up, open a private chat with me and send ${commandText(message.address.channel, "start")} — I'll walk you through signing in to ChatGPT.`,
      );
      return;
    }
    await this.sendLogin(
      message.responder,
      await this.#codex.startDeviceLogin(),
      message.address.channel,
      `${introText}\n\nOne thing first: let's connect your ChatGPT account.`,
    );
  }

  private async ensureSignedIn(message: InboundMessage): Promise<SignInDecision> {
    if (this.#signedInConfirmed) return "ready";
    const status = await this.#codex.account().catch(() => undefined);
    // If the status check itself fails, run the turn anyway so the real error surfaces.
    if (status === undefined) return "ready";
    if (!needsLogin(status)) {
      this.#signedInConfirmed = true;
      return "ready";
    }
    if (isPrivate(message)) {
      await this.sendLogin(
        message.responder,
        await this.#codex.startDeviceLogin(),
        message.address.channel,
        "Almost there — I need you to sign in to ChatGPT before I can work on that. I'll start on your message as soon as you're in.",
        message,
      );
      return "deferred";
    } else {
      await message.responder.sendText(
        `Codex isn't signed in yet. Open a private chat with me and send ${commandText(message.address.channel, "start")} to set it up.`,
      );
      return "rejected";
    }
  }

  private async handleLoginCompleted(
    notification: AccountLoginCompletedNotification,
  ): Promise<void> {
    if (notification.success) this.#signedInConfirmed = true;
    const pendingLogins = this.takePendingLogins(notification.loginId);
    for (const pending of pendingLogins) {
      try {
        if (notification.success) {
          const account = (await this.#codex.account().catch(() => undefined))?.account;
          const summary =
            account === undefined || account === null ? "signed in" : accountSummary(account);
          const next =
            pending.resume === undefined
              ? "All set — send me a message and I'll get to work."
              : "All set — starting on your message now.";
          await pending.responder.sendText(`✅ You're ${summary}. ${next}`);
          if (pending.resume !== undefined) {
            await this.runUserTurn(pending.resume);
          }
        } else {
          await pending.responder.sendText(
            `Sign-in didn't go through${
              notification.error === null ? "" : `: ${notification.error}`
            }. Send ${commandText(pending.channel, "login")} to try again with a fresh code.`,
          );
        }
      } catch (error) {
        this.#logger.error("Could not deliver sign-in confirmation", error);
      } finally {
        if (pending.resume !== undefined) await this.disposeMessage(pending.resume);
      }
    }
  }

  private async sendLogin(
    responder: MessageResponder,
    login: LoginAccountResponse,
    channel: string,
    intro?: string,
    resume?: InboundMessage,
  ): Promise<void> {
    const prefix = intro === undefined ? "" : `${intro}\n\n`;
    switch (login.type) {
      case "chatgptDeviceCode":
        await responder.sendText(
          `${prefix}Tap the button below and enter this one-time code on the sign-in page:\n\n${login.userCode}\n\nI'll confirm here the moment you're in.`,
          {
            button: { label: "Open sign-in", kind: "url", url: login.verificationUrl },
          },
        );
        this.registerPendingLogin(login.loginId, responder, channel, resume);
        return;
      case "chatgpt":
        await responder.sendText(
          `${prefix}Open the sign-in page to continue. I'll confirm here the moment you're in.`,
          {
            button: { label: "Open sign-in", kind: "url", url: login.authUrl },
          },
        );
        this.registerPendingLogin(login.loginId, responder, channel, resume);
        return;
      case "apiKey":
        await responder.sendText("Codex is configured to use an API key.");
        return;
      case "chatgptAuthTokens":
        await responder.sendText("Codex is configured with ChatGPT authentication tokens.");
    }
  }

  private registerPendingLogin(
    loginId: string,
    responder: MessageResponder,
    channel: string,
    resume?: InboundMessage,
  ): void {
    const existing = this.#pendingLogins.get(loginId);
    if (existing !== undefined) {
      clearTimeout(existing.timer);
      if (existing.resume !== undefined) void this.disposeMessage(existing.resume);
    }
    const timer = setTimeout(() => {
      const expired = this.#pendingLogins.get(loginId);
      if (expired?.timer !== timer) return;
      this.#pendingLogins.delete(loginId);
      if (expired.resume !== undefined) void this.disposeMessage(expired.resume);
    }, loginCodeTtl);
    timer.unref();
    this.#pendingLogins.set(loginId, {
      responder,
      timer,
      channel,
      ...(resume === undefined ? {} : { resume }),
    });
  }

  private takePendingLogins(loginId: string | null): readonly PendingLogin[] {
    const taken: PendingLogin[] = [];
    for (const [id, pending] of this.#pendingLogins) {
      if (loginId !== null && id !== loginId) continue;
      clearTimeout(pending.timer);
      this.#pendingLogins.delete(id);
      taken.push(pending);
    }
    return taken;
  }

  private async disposeMessage(message: InboundMessage): Promise<void> {
    await message.dispose?.().catch((error: unknown) => {
      this.#logger.debug("Could not release inbound message resources", {
        channel: message.address.channel,
        conversation: message.address.key,
        error: errorMessage(error),
      });
    });
  }

  private async requirePrivateChat(message: InboundMessage): Promise<boolean> {
    if (isPrivate(message)) return true;
    await message.responder.sendText("This command is available in a private bot chat only.");
    return false;
  }

  private async statusText(message: InboundMessage): Promise<string> {
    const channel = message.address.channel;
    const runtime = runtimeStatusSummary(this.#runtimeCommand.status());
    const response = await this.#codex.account().catch((error: unknown) => {
      throw new BridgeError(
        `Codex app-server is unavailable: ${errorMessage(error)}. Runtime status: ${runtime.detail}. Send ${commandText(channel, "restart")} to recover it.`,
        "CODEX_STATUS_UNAVAILABLE",
      );
    });
    const account = response.account;
    const accountStatus =
      account === null
        ? response.requiresOpenaiAuth
          ? `Codex app-server is connected. Not signed in — send ${commandText(channel, "login")} to connect ChatGPT.`
          : "Codex app-server is connected. This configuration does not require OpenAI sign-in."
        : `Codex app-server is connected. You're ${accountSummary(account)}.`;
    const lines = [accountStatus];
    if (runtime.degraded) lines.push(`Runtime needs attention: ${runtime.detail}`);
    if (message.isAdmin && isPrivate(message) && account?.type === "chatgpt" && response.userId) {
      const reminder = await this.#codex
        .securityReminder(response.userId, response.workspaceRouting?.chatgptAccountId)
        .catch(() => undefined);
      if (reminder) lines.push(reminder);
    }
    return lines.join("\n");
  }
}

function runtimeStatusSummary(status: CodexRuntimeStatus): {
  readonly degraded: boolean;
  readonly detail: string;
} {
  const degraded = status.state === "degraded" || status.restartRequired;
  const detail =
    status.state === "restarting" && status.restartRequired
      ? `the app-server is being relaunched automatically${status.lastError === null ? "" : ` after: ${status.lastError}`}`
      : (status.lastError ??
        (status.restartRequired
          ? "an app-server restart is required to apply startup-only changes"
          : status.state));
  return { degraded, detail };
}

function accountSummary(account: Account): string {
  switch (account.type) {
    case "apiKey":
      return "authenticated with an OpenAI API key";
    case "chatgpt":
      return account.workspaceName === null
        ? `signed in to ChatGPT (${account.planType})`
        : `signed in to ChatGPT (${account.planType}, ${account.workspaceName})`;
    case "amazonBedrock":
      return "authenticated through Amazon Bedrock";
    case "gcp":
      return "authenticated through Google Cloud";
  }
}

function needsLogin(status: GetAccountResponse): boolean {
  return status.account === null && status.requiresOpenaiAuth;
}

function isPrivate(message: InboundMessage): boolean {
  return message.address.isPrivate && !message.address.isGuest;
}

function messageOwner(message: InboundMessage): ProviderReference {
  return {
    provider: message.address.channel,
    resource: "user",
    id: message.sender.id,
  };
}

function messageConversation(message: InboundMessage): ProviderReference {
  return {
    provider: message.address.channel,
    resource: "conversation",
    id: message.address.key,
  };
}

function commandText(channel: string, command: string): string {
  return channelTraits(channel).commandText(command);
}
