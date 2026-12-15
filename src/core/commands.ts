/**
 * Wirebot's own chat commands: the one list `/help`, Telegram's menu and
 * Slack's and Discord's slash commands are drawn from. Any other command
 * goes to the agent as written, so the agent's own (`/compact`, `/review`…)
 * work in every chat.
 */
import { channelTraits } from "./channel.js";

/** A command's name, as agents name theirs too: `compact`, `review-branch`, `prompts:draft`. */
export const commandName = "[a-z][a-z0-9_]*(?:[:-][a-z0-9_]+)*";

export interface BotCommand {
  readonly command: string;
  readonly menuDescription: string;
  readonly help: string;
}

export const botCommands: readonly BotCommand[] = [
  { command: "start", menuDescription: "Set up Wirebot", help: "show setup and sign-in help" },
  {
    command: "new",
    menuDescription: "Start a new session",
    help: "start a fresh session with the same provider",
  },
  {
    command: "back",
    menuDescription: "Return to the previous session",
    help: "return to the previous session",
  },
  { command: "stop", menuDescription: "Stop the running turn", help: "stop the current turn" },
  {
    command: "model",
    menuDescription: "Choose the provider and model",
    help: "choose this chat's provider and model",
  },
  { command: "schedules", menuDescription: "List scheduled runs", help: "list scheduled runs" },
  {
    command: "status",
    menuDescription: "Show providers and sign-in",
    help: "check the providers and their sign-in",
  },
  {
    command: "login",
    menuDescription: "Sign in to a provider",
    help: "sign a provider in (/login claude)",
  },
  { command: "logout", menuDescription: "Sign out of a provider", help: "sign a provider out" },
  {
    command: "web",
    menuDescription: "Open Wirebot in a browser",
    help: "get a temporary browser sign-in link",
  },
  { command: "config", menuDescription: "Open Wirebot settings", help: "open Wirebot settings" },
  {
    command: "restart",
    menuDescription: "Restart the providers",
    help: "restart the providers once they finish",
  },
  { command: "help", menuDescription: "Show commands", help: "show this help" },
];

/** Commands about Wirebot as a whole; every other one acts on the chat it is sent in. */
const instanceCommands: ReadonlySet<string> = new Set([
  "start",
  "help",
  "status",
  "login",
  "logout",
  "web",
  "config",
  "restart",
]);

/** Commands that change what everyone shares, for admins only. */
export const instanceAdminCommands: ReadonlySet<string> = new Set([
  "config",
  "web",
  "login",
  "logout",
  "restart",
]);

/** Denial for instance-admin commands; connectors reuse it where they intercept /config. */
export const instanceAdminOnlyText =
  "This command changes Wirebot for everyone using it and is limited to its admins.";

/** Whether a command needs to know which chat it is for (agent commands do too). */
export function isConversationCommand(name: string): boolean {
  return !instanceCommands.has(name);
}

export function isWirebotCommand(name: string): boolean {
  return name === "continue" || botCommands.some((entry) => entry.command === name);
}

export function helpText(channel: string, agentCommands: readonly string[]): string {
  const typed = channelTraits(channel).agentCommandText;
  const own = agentCommands.filter((name) => !isWirebotCommand(name));
  const agentLine =
    own.length === 0
      ? `Any other command goes to the provider as written, such as ${typed("compact")}.`
      : `Any other command goes to the provider as written. This chat's provider has: ${own.map(typed).join(", ")}.`;
  return [
    "Send me a message and I'll work on it with this chat's provider.",
    "",
    ...botCommands.map((entry) => `${commandText(channel, entry.command)} — ${entry.help}`),
    "",
    agentLine,
  ].join("\n");
}

export function commandText(channel: string, command: string): string {
  return channelTraits(channel).commandText(command);
}
