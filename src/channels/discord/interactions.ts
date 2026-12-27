/**
 * What people do with Discord's own controls: commands from the menu and
 * their completion, a question's answers, the settings' menus, and the
 * buttons under a message.
 */
import {
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Client,
  type Interaction,
  MessageFlags,
  type StringSelectMenuInteraction,
} from "discord.js";
import type { InboundCommand, InboundMessage, Inbox } from "../../core/channel.js";
import { agentCommandName, isConversationCommand } from "../../core/commands.js";
import { withTimeout } from "../../shared/async.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { compactTruncate } from "../../shared/text.js";
import { decodeCommandAction } from "../command-actions.js";
import { nativeIds } from "../native-ids.js";
import { discordAddress } from "./chat.js";
import { CommandAnswer } from "./command-answer.js";
import { commandOf, isAnsweredInPrivate, menuChoices } from "./commands.js";
import { type DiscordConfigUi, discordConfigActionPrefix } from "./config-ui.js";
import type { DiscordQuestions } from "./questions.js";
import type { DiscordResponder, ReplyChat } from "./reply.js";

/** What the interactions need of the connector they come through. */
export interface InteractionHost {
  readonly client: Client;
  readonly questions: DiscordQuestions;
  readonly configUi: DiscordConfigUi | undefined;
  readonly logger: Logger;
  isAllowed(userId: string): boolean;
  isAdmin(userId: string): boolean;
  responder(chat: ReplyChat, personName: string): DiscordResponder;
  /**
   * Give the core a command in its turn among the chat's messages; resolves
   * once it is done. The turn is taken now, and `read` in it.
   */
  receive(
    channelId: string,
    command: InboundCommand,
    read: () => Promise<InboundMessage>,
  ): Promise<void>;
  suggest: Inbox["suggest"];
}

type RunCommand = ChatInputCommandInteraction | ButtonInteraction;

/** Discord waits 3 seconds for a completion. */
const suggestTimeoutMs = 2_500;
const notAllowedText = "You are not on this Wirebot instance's allow list.";
const noSuchCommandText = `Give the command as the provider calls it, such as \`/${agentCommandName} compact\`.`;
const threadNeededText =
  "In servers each Discord thread is its own conversation. Run this command in a Wirebot thread or a direct message.";

export class DiscordInteractions {
  readonly #host: InteractionHost;

  public constructor(host: InteractionHost) {
    this.#host = host;
  }

  /** Start on an interaction; false, and nothing done, for one with none of Wirebot's controls. */
  public take(interaction: Interaction): boolean {
    const work = this.workFor(interaction);
    if (work !== undefined) void this.doing(interaction, work);
    return work !== undefined;
  }

  private workFor(interaction: Interaction): (() => Promise<void>) | undefined {
    // Wirebot's commands are the application's own; a server's are some script's.
    if (
      (interaction.isCommand() || interaction.isAutocomplete()) &&
      interaction.commandGuildId !== null
    ) {
      return undefined;
    }
    if (interaction.isAutocomplete()) return async () => await this.complete(interaction);
    if (interaction.isChatInputCommand()) return async () => await this.runFromMenu(interaction);
    if (!interaction.isButton() && !interaction.isStringSelectMenu()) return undefined;
    const { customId } = interaction;
    if (this.#host.questions.owns(customId)) {
      return async () => await this.#host.questions.press(interaction);
    }
    if (customId.startsWith(`${discordConfigActionPrefix}:`)) {
      return async () => await this.pressSettings(interaction);
    }
    const command = interaction.isButton() ? decodeCommandAction(customId) : undefined;
    if (!interaction.isButton() || command === undefined) return undefined;
    return async () => await this.pressCommand(interaction, command);
  }

  private async doing(interaction: Interaction, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.#host.logger.error("Discord interaction handling failed", error, {
        interactionId: interaction.id,
      });
      await reportFailure(interaction, error);
    }
  }

  private async complete(interaction: AutocompleteInteraction): Promise<void> {
    const { channelId, user, commandName } = interaction;
    try {
      const suggestions =
        channelId === null || !this.#host.isAllowed(user.id)
          ? []
          : await withTimeout(
              this.#host.suggest(
                this.address(interaction, channelId),
                commandName,
                interaction.options.getFocused(),
              ),
              suggestTimeoutMs,
              "No suggestions in time",
            ).catch(() => []);
      await interaction.respond(menuChoices(suggestions));
    } catch (error) {
      // The person types on without a list; what they type is taken as it is.
      this.#host.logger.debug("Could not complete a Discord command", {
        command: commandName,
        error: errorMessage(error),
      });
    }
  }

  private async runFromMenu(interaction: ChatInputCommandInteraction): Promise<void> {
    const { channelId, user } = interaction;
    if (channelId === null) return;
    if (!this.#host.isAllowed(user.id)) {
      await tellAlone(interaction, notAllowedText);
      return;
    }
    const command = commandOf(interaction);
    if (command === undefined) {
      await tellAlone(interaction, noSuchCommandText);
      return;
    }
    const isChat = isDirect(interaction) || interaction.channel?.isThread() === true;
    if (!isChat && isConversationCommand(command.name)) {
      await tellAlone(interaction, threadNeededText);
      return;
    }
    const holding = this.acknowledge(interaction, command);
    const chat = holding.then((answer) => ({ channelId, userId: user.id, answer }));
    await this.run(interaction, `command:${interaction.id}`, command, chat);
    await (await holding)?.dismiss();
  }

  /**
   * Tell Discord in time that the command arrived. One of Wirebot's gets a
   * place for its answer; the provider's work outlives any such place, so it
   * gets a line saying what runs, and is answered in ordinary messages.
   */
  private async acknowledge(
    interaction: ChatInputCommandInteraction,
    command: InboundCommand,
  ): Promise<CommandAnswer | undefined> {
    const { commandName } = interaction;
    if (commandName !== agentCommandName) {
      const hidden = isAnsweredInPrivate(commandName);
      return await CommandAnswer.hold(interaction, hidden, this.#host.logger);
    }
    // Discord does not show the others what was passed to a command.
    await interaction.reply({
      content: `-# Running ${compactTruncate(asTyped(command), 200)}`,
      flags: MessageFlags.SuppressEmbeds,
    });
    return undefined;
  }

  private async pressCommand(
    interaction: ButtonInteraction,
    command: InboundCommand,
  ): Promise<void> {
    const { channelId, user, message } = interaction;
    if (!this.#host.isAllowed(user.id)) {
      await tellAlone(interaction, notAllowedText);
      return;
    }
    // The button has done its work, and goes.
    const chat = interaction
      .update({ components: [] })
      .then(() => ({ channelId, userId: user.id, replyToMessageId: message.id }));
    await this.run(interaction, `action:${interaction.id}`, command, chat);
  }

  private async pressSettings(
    interaction: ButtonInteraction | StringSelectMenuInteraction,
  ): Promise<void> {
    const { channelId, user, customId, message } = interaction;
    await interaction.deferUpdate();
    if (!isDirect(interaction) || !this.#host.isAllowed(user.id) || !this.#host.isAdmin(user.id)) {
      await interaction.followUp({
        content: "Wirebot settings are available to its admins in direct messages.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const { configUi } = this.#host;
    if (customId === `${discordConfigActionPrefix}:back`) {
      await configUi?.showOverview(channelId, message.id);
      return;
    }
    const picked = interaction.isStringSelectMenu() ? interaction.values[0] : undefined;
    if (picked === undefined) return;
    if (customId === `${discordConfigActionPrefix}:field`) {
      await configUi?.handleField(channelId, message.id, picked);
      return;
    }
    const field = customId.slice(`${discordConfigActionPrefix}:value:`.length);
    await configUi?.handleValue(channelId, message.id, field, picked);
  }

  /**
   * Give the core a command once `chat` is known, which is when Discord has
   * heard that the command arrived. It keeps its place before a message the
   * person sends meanwhile: one after `/new` is for the new session.
   */
  private async run(
    interaction: RunCommand,
    id: string,
    command: InboundCommand,
    chat: Promise<ReplyChat>,
  ): Promise<void> {
    const { channelId, user } = interaction;
    // It may fail before the command's turn, which is where the failure counts.
    chat.catch(() => undefined);
    await this.#host.receive(channelId, command, async () => ({
      id,
      responder: this.#host.responder(await chat, personName(interaction)),
      address: this.address(interaction, channelId),
      sender: { id: user.id, displayName: personName(interaction) },
      text: asTyped(command),
      command,
      attachments: [],
      context: nativeIds("discord", [
        ["guild_id", interaction.guildId],
        ["channel_id", channelId],
        ["user.id", user.id],
      ]),
      isAdmin: this.#host.isAdmin(user.id),
    }));
  }

  private address(interaction: Interaction, channelId: string) {
    return discordAddress(
      this.#host.client,
      channelId,
      isDirect(interaction),
      personName(interaction),
    );
  }
}

function isDirect(interaction: Interaction): boolean {
  return interaction.channel?.isDMBased() === true;
}

function personName(interaction: Interaction): string {
  return interaction.inCachedGuild()
    ? interaction.member.displayName
    : interaction.user.displayName;
}

function asTyped({ name, args }: InboundCommand): string {
  return args.length === 0 ? `/${name}` : `/${name} ${args}`;
}

/** Answer so that only the person who acted sees it. */
async function tellAlone(interaction: RunCommand, content: string): Promise<void> {
  await interaction.reply({ content, flags: MessageFlags.Ephemeral });
}

async function reportFailure(interaction: Interaction, error: unknown): Promise<void> {
  if (!interaction.isRepliable()) return;
  const message = {
    content: `Bridge error: ${errorMessage(error)}`.slice(0, 2_000),
    flags: MessageFlags.Ephemeral,
  } as const;
  await (interaction.deferred || interaction.replied
    ? interaction.followUp(message)
    : interaction.reply(message)
  ).catch(() => undefined);
}
