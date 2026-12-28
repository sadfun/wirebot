/**
 * Wirebot's commands in Discord's own menu: one for each, and `/agent` for the
 * provider's, which differ from chat to chat while Discord keeps one list for
 * all of them.
 */
import {
  type ChatInputCommandInteraction,
  InteractionContextType,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
  SlashCommandBuilder,
} from "discord.js";
import type { InboundCommand, Suggestion } from "../../core/channel.js";
import { agentCommandName, type BotCommand, botCommands } from "../../core/commands.js";
import { truncate } from "../../shared/text.js";
import { agentCommand } from "./message.js";

const agentCommandOption = "command";
const agentTextOption = "text";
const listedSuggestions = 25;
const suggestionLimit = 100;

/** Commands whose answer concerns everyone in the chat; the others' is for the person who asked. */
const answeredToEveryone: ReadonlySet<string> = new Set(["new", "stop", "model"]);

export function menuCommands(): RESTPostAPIChatInputApplicationCommandsJSONBody[] {
  return [...botCommands.map(menuCommand), agentMenuCommand()].map((command) => command.toJSON());
}

/** The command a person ran from the menu; undefined when `/agent` was given no command's name. */
export function commandOf(interaction: ChatInputCommandInteraction): InboundCommand | undefined {
  const { commandName, options } = interaction;
  if (commandName === agentCommandName) {
    const text = options.getString(agentTextOption) ?? "";
    return agentCommand(`${options.getString(agentCommandOption, true)} ${text}`);
  }
  const argument = botCommands.find((entry) => entry.command === commandName)?.argument;
  const args = argument === undefined ? "" : (options.getString(argument.name)?.trim() ?? "");
  return { name: commandName, args };
}

/** Whether only the person who ran the command sees its first answer. */
export function isAnsweredInPrivate(commandName: string): boolean {
  return !answeredToEveryone.has(commandName);
}

/** The suggestions as Discord takes them. A value it would cut is left out: it would be another one. */
export function menuChoices(
  suggestions: readonly Suggestion[],
): readonly { readonly name: string; readonly value: string }[] {
  return suggestions
    .filter(
      ({ label, value }) => label.length > 0 && value.length > 0 && value.length <= suggestionLimit,
    )
    .slice(0, listedSuggestions)
    .map(({ label, value }) => ({ name: truncate(label, suggestionLimit), value }));
}

function menuCommand(entry: BotCommand) {
  const command = new SlashCommandBuilder()
    .setName(entry.command)
    .setDescription(entry.menuDescription)
    .setContexts(
      entry.where === "private"
        ? [InteractionContextType.BotDM]
        : [InteractionContextType.Guild, InteractionContextType.BotDM],
    );
  const { argument } = entry;
  if (argument === undefined) return command;
  return command.addStringOption((option) =>
    option
      .setName(argument.name)
      .setDescription(argument.description)
      .setAutocomplete(argument.free !== true),
  );
}

function agentMenuCommand() {
  return (
    new SlashCommandBuilder()
      .setName(agentCommandName)
      // Discord searches descriptions too, so somebody typing /compact is shown this.
      .setDescription("Run one of the provider's own commands, such as compact or review")
      .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM)
      .addStringOption((option) =>
        option
          .setName(agentCommandOption)
          .setDescription("The command")
          .setRequired(true)
          .setAutocomplete(true),
      )
      .addStringOption((option) =>
        option.setName(agentTextOption).setDescription("What to pass to it"),
      )
  );
}
