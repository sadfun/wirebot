/**
 * The settings in a direct chat, where there is no web app: menus in the
 * hidden answer to `/config`, which the owner alone sees. A press counts only
 * on a menu that was sent from here. An agent can send others, as the bot.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type ChatInputCommandInteraction,
  type MessageActionRowComponentBuilder,
  MessageFlags,
  StringSelectMenuBuilder,
  type StringSelectMenuInteraction,
} from "discord.js";
import type { SettingsSnapshot } from "../../agents/settings.js";
import { trimInsertionOrdered } from "../../shared/collections.js";
import {
  applyConfigValue,
  type ConfigPickerModel,
  findField,
  overviewModel,
  pickerModel,
  type SettingsAccess,
} from "../config-fields.js";
import type { DiscordActionRow } from "./api.js";

export type { SettingsAccess } from "../config-fields.js";

export const discordConfigActionPrefix = "wirebot_cfg";

/** Said to a typed `/config`: an agent could change a message's menus under the owner's hand. */
export const settingsInMenuText =
  "Pick `/config` from the menu of commands: its answer is for your eyes alone, and a message here is not.";
/** Said to a press on a menu of before a restart, or of somebody else's. */
export const closedSettingsText = "These settings are closed. Pick `/config` again.";

const menuLimit = 100;

interface DiscordConfigScreen {
  readonly content: string;
  readonly components: readonly DiscordActionRow[];
}

export class DiscordConfigUi {
  readonly #config: SettingsAccess;
  /** The messages that are its menus. */
  readonly #menus = new Set<string>();

  public constructor(config: SettingsAccess) {
    this.#config = config;
  }

  public async open(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const { id } = await interaction.editReply(overviewScreen(await this.#config.read()));
    this.#menus.add(id);
    trimInsertionOrdered(this.#menus, menuLimit);
  }

  public isMenu(messageId: string): boolean {
    return this.#menus.has(messageId);
  }

  public async press(interaction: ButtonInteraction | StringSelectMenuInteraction): Promise<void> {
    await interaction.deferUpdate();
    const screen = await this.screenAfter(interaction);
    if (screen !== undefined) await interaction.editReply(screen);
  }

  private async screenAfter(
    interaction: ButtonInteraction | StringSelectMenuInteraction,
  ): Promise<DiscordConfigScreen | undefined> {
    const { customId } = interaction;
    if (customId === `${discordConfigActionPrefix}:back`) {
      return overviewScreen(await this.#config.read());
    }
    const picked = interaction.isStringSelectMenu() ? interaction.values[0] : undefined;
    if (picked === undefined) return undefined;
    if (customId === `${discordConfigActionPrefix}:field`) {
      const field = findField(await this.#config.read(), picked);
      return field === undefined ? undefined : pickerScreen(pickerModel(field));
    }
    const field = customId.slice(`${discordConfigActionPrefix}:value:`.length);
    const status = await applyConfigValue(this.#config, field, picked);
    return overviewScreen(await this.#config.read(), status);
  }
}

function overviewScreen(snapshot: SettingsSnapshot, status?: string): DiscordConfigScreen {
  const model = overviewModel(snapshot, status);
  const content = [
    `**${model.title}**`,
    ...(model.status === undefined ? [] : [model.status]),
    ...model.fields.map((field) => `**${field.label}:** ${field.value}`),
    ...model.warnings,
    `_${model.footer}_`,
  ]
    .join("\n")
    .slice(0, 2_000);
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`${discordConfigActionPrefix}:field`)
    .setPlaceholder("Choose a setting")
    .addOptions(
      model.fields.map((field) => ({
        label: field.label,
        value: field.key,
        description: `Current: ${field.value}`.slice(0, 100),
      })),
    );
  return { content, components: [row(menu)] };
}

function pickerScreen(model: ConfigPickerModel): DiscordConfigScreen {
  const options = model.options
    .map((option) => ({
      label: option.label.slice(0, 100),
      value: option.encodedValue,
    }))
    .filter((option) => option.value.length <= 100)
    .slice(0, 25);
  const back = new ButtonBuilder()
    .setCustomId(`${discordConfigActionPrefix}:back`)
    .setLabel("Back")
    .setStyle(ButtonStyle.Secondary);
  const content = [
    `**${model.label}** — current: ${model.currentValue}`,
    ...(model.note === undefined ? [] : [model.note]),
  ].join("\n");
  return {
    content,
    components:
      options.length === 0
        ? [row(back)]
        : [
            row(
              new StringSelectMenuBuilder()
                .setCustomId(`${discordConfigActionPrefix}:value:${model.field}`)
                .setPlaceholder(`Choose ${model.label.toLowerCase()}`)
                .addOptions(options),
            ),
            row(back),
          ],
  };
}

function row(
  component: StringSelectMenuBuilder | ButtonBuilder,
): ActionRowBuilder<MessageActionRowComponentBuilder> {
  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(component);
}
