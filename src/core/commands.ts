/**
 * Wirebot's own chat commands: the one list `/help`, Telegram's menu and
 * Slack's and Discord's slash commands are drawn from. Any other command
 * goes to the agent as written, so the agent's own (`/compact`, `/review`…)
 * work in every chat.
 */
import type { InboundCommand } from "./channel.js";
import { agentCommandText, type CommandPlace, commandText } from "./command-text.js";

/** A command's name, as agents name theirs too: `compact`, `review-branch`, `prompts:draft`. */
export const commandName = "[a-z][a-z0-9_]*(?:[:-][a-z0-9_]+)*";

const wholeCommandName = new RegExp(`^${commandName}$`, "iu");

/** Codex lists its skills with its commands, as `$name`: they are named in a message, and no messenger takes them as a command. */
export function isCommandName(name: string): boolean {
  return wholeCommandName.test(name);
}

/** What `Inbox.suggest` takes for the provider's own commands, and the command a messenger that lists every command runs them with. */
export const agentCommandName = "agent";

export interface BotCommand {
  readonly command: string;
  readonly menuDescription: string;
  readonly help: string;
  /** `private`: it answers in a direct chat with the bot alone, so only the menus of those list it. */
  readonly where: "anywhere" | "private";
  /** What may follow it. Every command works without; `Inbox.suggest` completes it, unless it is `free` text. */
  readonly argument?: {
    readonly name: string;
    readonly description: string;
    readonly free?: true;
  };
}

export const botCommands: readonly BotCommand[] = [
  {
    command: "new",
    menuDescription: "Start a new session",
    help: "start a fresh session with the same provider",
    where: "anywhere",
    argument: { name: "message", description: "What to work on in it", free: true },
  },
  {
    command: "stop",
    menuDescription: "Stop everything running in this chat",
    help: "stop everything running in this chat",
    where: "anywhere",
  },
  {
    command: "model",
    menuDescription: "Choose the provider and model",
    help: "choose this chat's provider and model",
    where: "anywhere",
    argument: { name: "model", description: "A provider, a model, or both" },
  },
  {
    command: "readonly",
    menuDescription: "Let the agent look but change no file",
    help: "let this chat's agent look but change no file, or change files again",
    where: "anywhere",
    argument: { name: "state", description: "on or off" },
  },
  {
    command: "schedules",
    menuDescription: "List scheduled runs",
    help: "list the scheduled runs of every chat",
    where: "anywhere",
  },
  {
    command: "status",
    menuDescription: "Show providers and sign-in",
    help: "check the providers and their sign-in",
    where: "anywhere",
  },
  {
    command: "login",
    menuDescription: "Sign in to a provider",
    help: "sign a provider in",
    where: "private",
    argument: { name: "provider", description: "Which provider" },
  },
  {
    command: "logout",
    menuDescription: "Sign out of a provider",
    help: "sign a provider out",
    where: "private",
    argument: { name: "provider", description: "Which provider" },
  },
  {
    command: "config",
    menuDescription: "Open Wirebot settings",
    help: "open Wirebot settings",
    where: "private",
  },
  {
    command: "web",
    menuDescription: "Open Wirebot in a browser",
    help: "get a temporary browser sign-in link",
    where: "private",
  },
  {
    command: "restart",
    menuDescription: "Restart the providers",
    help: "restart the providers once they finish",
    where: "private",
  },
  { command: "help", menuDescription: "Show commands", help: "show this help", where: "anywhere" },
  {
    command: "start",
    menuDescription: "Set up Wirebot",
    help: "show setup and sign-in help",
    where: "anywhere",
  },
];

/** What a message that begins with a command is. */
export interface CommandReading {
  /** The command it is; none when it is a message like any other. */
  readonly command?: InboundCommand;
  /** The message is read whole, its files and what it replies to with it. */
  readonly whole: boolean;
  /** It takes back the messages before it, so it waits for none of them to be read. */
  readonly urgent: boolean;
}

/**
 * Agents read a command only from a message that is the command alone, so one
 * with files is a message. What comes with `/new` is the message that begins
 * the new session.
 */
export function readCommand(
  command: InboundCommand | undefined,
  hasFiles: boolean,
): CommandReading {
  if (command === undefined) return { whole: true, urgent: false };
  const urgent = takesBack(command);
  if (command.name === "new" && (hasFiles || command.args.length > 0)) {
    return { command, whole: true, urgent };
  }
  if (hasFiles) return { whole: true, urgent: false };
  return { command, whole: false, urgent };
}

/** Whether a command takes back the messages that came before it. */
export function takesBack(command: InboundCommand): boolean {
  return command.name === "new" || command.name === "stop";
}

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

/** Commands that change what everyone shares, for the owner alone. */
export const ownerCommands: ReadonlySet<string> = new Set([
  "config",
  "web",
  "login",
  "logout",
  "restart",
]);

/** Refusal of the owner's commands; connectors reuse it where they intercept /config. */
export const ownerOnlyText =
  "This changes Wirebot for everyone who uses it, so only its owner can do it.";

/** Told to someone who writes to the bot where they are not let in. */
export const notLetInText =
  "You can't use this Wirebot here. Its owner decides who can: ask them to let you in, and they will find you in its settings, under Access.";

/** Refusal of a command that answers in a direct chat alone; connectors reuse it where they intercept one. */
export const privateChatOnlyText = "This command is available in a private bot chat only.";

/** Whether a command needs to know which chat it is for (agent commands do too). */
export function isConversationCommand(name: string): boolean {
  return !instanceCommands.has(name);
}

export function isPrivateCommand(name: string): boolean {
  return botCommands.some((entry) => entry.command === name && entry.where === "private");
}

export function isWirebotCommand(name: string): boolean {
  return name === "continue" || botCommands.some((entry) => entry.command === name);
}

/** The commands a person may use: the owner all of them. */
export function commandsFor(isOwner: boolean): readonly BotCommand[] {
  return isOwner ? botCommands : botCommands.filter(({ command }) => !ownerCommands.has(command));
}

export function helpText(
  place: CommandPlace,
  agentCommands: readonly string[],
  isOwner: boolean,
): string {
  const typed = (command: string): string => agentCommandText(place, command);
  const own = agentCommands.filter((name) => !isWirebotCommand(name));
  const agentLine =
    own.length === 0
      ? `Any other command goes to the provider as written, such as ${typed("compact")}.`
      : `Any other command goes to the provider as written. This chat's provider has: ${own.map(typed).join(", ")}.`;
  return [
    "Send me a message and I'll work on it with this chat's provider.",
    "",
    ...commandsFor(isOwner).map((entry) => `${typedWhereItWorks(place, entry)} — ${entry.help}`),
    "",
    agentLine,
  ].join("\n");
}

/** A command as people type it: one for a direct chat alone, as they type it there. */
function typedWhereItWorks(place: CommandPlace, entry: BotCommand): string {
  if (entry.where === "anywhere" || place.isPrivate) return commandText(place, entry.command);
  return `${commandText({ ...place, isPrivate: true }, entry.command)} (in a direct chat with me)`;
}
