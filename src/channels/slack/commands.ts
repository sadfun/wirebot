/**
 * Wirebot's commands in Slack: `/wirebot <word>` in a direct chat, and
 * `@Wirebot /<word>` inside a thread, where Slack takes no slash command. In
 * a channel each thread is a chat, so a command typed outside of them has
 * none to act on, and the person who typed it is told where to.
 */
import type { InboundCommand } from "../../core/channel.js";
import { commandText } from "../../core/command-text.js";
import {
  commandName,
  isConversationCommand,
  isPrivateCommand,
  privateChatOnlyText,
} from "../../core/commands.js";

/** As the app's manifest names it. A command someone adds to the app beside it is for a script. */
export const wirebotSlashCommand = "/wirebot";

/** What follows `/wirebot`: a command and its arguments as written. Anything else asks for help. */
export function parseSlashCommand(typed: string): InboundCommand {
  const [, word = "", args = ""] = /^(\S*)\s*([\s\S]*)$/u.exec(typed.trim()) ?? [];
  const name = word.toLowerCase();
  return new RegExp(`^${commandName}$`, "u").test(name)
    ? { name, args: name === "help" ? "" : args }
    : { name: "help", args: "" };
}

/** Why `/wirebot <name>` cannot run in a channel, if it cannot. */
export function slashCommandRefusal(name: string): string | undefined {
  if (isPrivateCommand(name)) return privateChatOnlyText;
  return isConversationCommand(name) ? whereToType(name) : undefined;
}

/** Why `@Wirebot /<name>` cannot run in a channel or a thread, if it cannot. */
export function mentionedCommandRefusal(name: string, inThread: boolean): string | undefined {
  if (isPrivateCommand(name)) return privateChatOnlyText;
  // The message starts a thread of its own, so there is nothing yet to stop or to start over.
  return !inThread && (name === "new" || name === "stop") ? whereToType(name) : undefined;
}

function whereToType(name: string): string {
  const inThread = `\`${typed(name, false)}\``;
  const inDirect = `\`${typed(name, true)}\``;
  switch (name) {
    case "new":
      return `In a channel, every thread is its own chat. Mention @Wirebot in a new message to start one, or write ${inThread} inside a thread to start that one over.`;
    case "stop":
      return `Write ${inThread} inside the thread that is working, or press Stop there.`;
    case "model":
      return `Each thread has its own model. Write ${inThread} inside the thread, or ${inDirect} in a direct message with me.`;
    default:
      return `Write ${inThread} inside the thread, or ${inDirect} in a direct message with me.`;
  }
}

function typed(name: string, isPrivate: boolean): string {
  return commandText({ channel: "slack", isPrivate }, name);
}
