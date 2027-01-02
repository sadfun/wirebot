/** How each messenger's people type a command, for texts that name one. The web app has them too. */
import type { ConversationAddress, InboundCommand } from "./channel.js";

/** The kind of chat a command is typed in: a messenger may take it differently in a direct one. */
export type CommandPlace = Pick<ConversationAddress, "channel" | "isPrivate">;

interface CommandStyle {
  /** One of Wirebot's commands. */
  wirebot(command: string, isPrivate: boolean): string;
  /** A command of the provider's own, which a messenger's menu may not list. */
  agent(command: string, isPrivate: boolean): string;
}

const slashed: CommandStyle = {
  wirebot: (command) => `/${command}`,
  agent: (command) => `/${command}`,
};

/** Slack takes no slash command inside a thread, where a chat in a channel lives. */
const slackCommand = (command: string, isPrivate: boolean): string =>
  isPrivate ? `/wirebot ${command}` : `@Wirebot /${command}`;

/** One missing here types commands as Telegram does. */
const commandStyles: Readonly<Record<string, CommandStyle>> = {
  slack: { wirebot: slackCommand, agent: slackCommand },
  // Its composer completes what begins with a slash into some bot's command.
  discord: { wirebot: slashed.wirebot, agent: (command) => `/agent ${command}` },
};

/** A command as somebody typed it, in the form all messengers have. */
export function typedCommand({ name, args }: InboundCommand): string {
  return args.length === 0 ? `/${name}` : `/${name} ${args}`;
}

export function commandText(place: CommandPlace, command: string): string {
  return (commandStyles[place.channel] ?? slashed).wirebot(command, place.isPrivate);
}

export function agentCommandText(place: CommandPlace, command: string): string {
  return (commandStyles[place.channel] ?? slashed).agent(command, place.isPrivate);
}
