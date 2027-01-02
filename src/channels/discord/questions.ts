/**
 * Questions in Discord's own form: a row of buttons for a few short options,
 * menus for more, and a line saying that the answer may be written. A
 * question is a message like any other, so it can be answered as long as it
 * stands there.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type MessageActionRowComponentBuilder,
  MessageFlags,
  StringSelectMenuBuilder,
  type StringSelectMenuInteraction,
} from "discord.js";
import type { ChoiceOption, Question } from "../../core/channel.js";
import { KeyedSerialQueue } from "../../shared/async.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { truncate } from "../../shared/text.js";
import { splitMarkdown } from "../markdown.js";
import {
  closedQuestionText,
  doneLabel,
  notYourQuestionText,
  type OpenQuestion,
  PendingQuestions,
  skipLabel,
  writtenHint,
} from "../questions.js";
import type { DiscordActionRow, DiscordMessagingApi } from "./api.js";
import type { CommandAnswer } from "./command-answer.js";

/** Where a question stands. */
interface AskedAt {
  readonly channelId: string;
  readonly messageId: string;
  /** The message's text without the hint, to write under it what became of the question. */
  readonly text: string;
}

const customIdPrefix = "wirebot_ask";
/** The settings that older versions drew in a chat, of which menus may still stand there. */
const settingsPrefix = "wirebot_cfg";
/** Of a message's 2,000 characters, the rest is for the hint and later for the outcome. */
const questionTextLimit = 1_650;
const buttonLabelLimit = 80;
const buttonsPerRow = 5;
/** Of a menu option's label and of its description. */
const menuTextLimit = 100;
const optionsPerMenu = 25;
/** A message has five rows; the last is for Done and Skip. */
const menusPerQuestion = 4;

export class DiscordQuestions {
  readonly #api: DiscordMessagingApi;
  readonly #logger: Logger;
  readonly #pending: PendingQuestions<AskedAt>;
  /** By question, the changes of its message one after another: a pick drawn late would undo the next, or the end. */
  readonly #changes = new KeyedSerialQueue();

  public constructor(api: DiscordMessagingApi, logger: Logger) {
    this.#api = api;
    this.#logger = logger;
    this.#pending = new PendingQuestions(async ({ token, context }, outcome) => {
      await this.#changes.run(token, async () => await this.close(context, outcome));
    });
  }

  /** Ask a person in a channel; `place` is the answer to the command the question comes from. */
  public async ask(
    channelId: string,
    userId: string,
    question: Question,
    signal?: AbortSignal,
    place?: CommandAnswer,
  ): Promise<readonly string[] | undefined> {
    return await this.#pending.ask(userId, question, signal, async (token) => {
      const post = async (
        content: string,
        components?: readonly DiscordActionRow[],
      ): Promise<string> =>
        (await place?.question(content, components)) ??
        (await this.#api.postMessage({ channelId, content, components }));
      const parts = splitMarkdown(questionText(question), questionTextLimit);
      for (const part of parts.slice(0, -1)) await post(part);
      const text = parts.at(-1) ?? "";
      const hint = writtenHint(question);
      const messageId = await post(
        hint === undefined ? text : `${text}\n\n-# ${hint}`,
        controls({ token, question, picked: new Set() }),
      );
      return { channelId, messageId, text };
    });
  }

  /** Whether the person's next message in the channel is an answer, so it needs no mention. */
  public takesWriting(userId: string, channelId: string): boolean {
    return this.#pending.takesWriting(userId, (asked) => asked.channelId === channelId);
  }

  public owns(customId: string): boolean {
    return customId.startsWith(`${customIdPrefix}:`) || customId.startsWith(`${settingsPrefix}:`);
  }

  public async press(interaction: ButtonInteraction | StringSelectMenuInteraction): Promise<void> {
    const [, token = "", action = ""] = interaction.customId.split(":");
    const open = await this.#pending.pressed(token);
    if (open === undefined) {
      await this.retire(interaction);
      return;
    }
    if (open.userId !== interaction.user.id) {
      await interaction.reply({ content: notYourQuestionText, flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.isStringSelectMenu() && open.question.multiple === true) {
      this.mark(open, Number(action), interaction.values);
      // Drawn again with the picks in it, the menu shows them on the person's other devices too.
      await this.#changes.run(open.token, async () => {
        await interaction.update({ components: controls(open) });
      });
      return;
    }
    // The answer counts whether or not Discord hears in time that the press arrived.
    const acknowledged = interaction.deferUpdate().catch((error: unknown) => {
      this.#logger.debug("Could not acknowledge an answer", { error: errorMessage(error) });
    });
    await this.settle(open, interaction.isStringSelectMenu() ? interaction.values[0] : action);
    await acknowledged;
  }

  public async closeAll(): Promise<void> {
    await this.#pending.closeAll();
  }

  private async settle(open: OpenQuestion<AskedAt>, answer: string | undefined): Promise<void> {
    if (answer === "done") {
      await this.#pending.answer(open.token);
      return;
    }
    if (answer === "skip") {
      await this.#pending.skip(open.token);
      return;
    }
    const option = open.question.options[Number(answer)];
    if (option !== undefined) await this.#pending.answer(open.token, [option.id]);
  }

  /** Take a menu's picks as they now are: Discord sends all of them each time. */
  private mark(open: OpenQuestion<AskedAt>, menu: number, values: readonly string[]): void {
    const first = menu * optionsPerMenu;
    const shown = open.question.options.slice(first, first + optionsPerMenu);
    for (const [index, option] of shown.entries()) {
      if (values.includes(String(first + index)) !== open.picked.has(option.id)) {
        this.#pending.toggle(open.token, option.id);
      }
    }
  }

  /**
   * Take the buttons off a question of before a restart, or one closed a moment
   * ago. Its text stays: it may say by now what became of the question.
   */
  private async retire(
    interaction: ButtonInteraction | StringSelectMenuInteraction,
  ): Promise<void> {
    await interaction.update({ components: [] });
    await interaction.followUp({ content: closedQuestionText, flags: MessageFlags.Ephemeral });
  }

  /** Write under a question what became of it. The answer counts whether or not this can be done. */
  private async close({ channelId, messageId, text }: AskedAt, outcome: string): Promise<void> {
    const content = `${text}\n\n${outcome}`;
    try {
      await this.#api.updateMessage({ channelId, messageId, content, components: [] });
    } catch (error) {
      this.#logger.warn("Could not close a question's message", { error: errorMessage(error) });
    }
  }
}

/** The prompt, with the options spelled out where their controls cannot say all of it. */
function questionText(question: Question): string {
  const asButtons = fitsButtons(question);
  const spelledOut = question.options.filter((option) =>
    asButtons
      ? option.description !== undefined
      : option.label.length > menuTextLimit || (option.description?.length ?? 0) > menuTextLimit,
  );
  const lines = spelledOut.map((option) =>
    option.description === undefined
      ? `- ${option.label}`
      : `- ${option.label}: ${option.description}`,
  );
  return [question.prompt, lines.join("\n")].filter((part) => part.length > 0).join("\n\n");
}

function fitsButtons({ options, multiple }: Question): boolean {
  return (
    multiple !== true &&
    options.length <= buttonsPerRow &&
    options.every((option) => option.label.length <= buttonLabelLimit)
  );
}

function controls(
  open: Pick<OpenQuestion<AskedAt>, "token" | "question" | "picked">,
): DiscordActionRow[] {
  const { token, question } = open;
  const answers = fitsButtons(question)
    ? [question.options.map((option, index) => button(token, String(index), option.label))]
    : menus(open).map((menu) => [menu]);
  const others = [
    ...(question.multiple === true ? [button(token, "done", doneLabel)] : []),
    ...(question.skippable === true
      ? [button(token, "skip", skipLabel).setStyle(ButtonStyle.Secondary)]
      : []),
  ];
  return [...answers, others].filter((components) => components.length > 0).map(row);
}

function menus({
  token,
  question,
  picked,
}: Pick<
  OpenQuestion<AskedAt>,
  "token" | "question" | "picked"
>): readonly StringSelectMenuBuilder[] {
  const count = Math.min(Math.ceil(question.options.length / optionsPerMenu), menusPerQuestion);
  return Array.from({ length: count }, (_, menu) => {
    const first = menu * optionsPerMenu;
    const options = question.options.slice(first, first + optionsPerMenu);
    const placeholder = question.multiple === true ? "Choose any" : "Choose one";
    const drawn = new StringSelectMenuBuilder()
      .setCustomId(`${customIdPrefix}:${token}:${menu}`)
      .setPlaceholder(count === 1 ? placeholder : `${placeholder} (${menu + 1} of ${count})`)
      .addOptions(
        options.map((option, index) => menuOption(option, first + index, picked.has(option.id))),
      );
    return question.multiple === true ? drawn.setMinValues(0).setMaxValues(options.length) : drawn;
  });
}

function menuOption(option: ChoiceOption, index: number, picked: boolean) {
  return {
    label: truncate(option.label, menuTextLimit),
    value: String(index),
    default: picked,
    ...(option.description === undefined || option.description.length === 0
      ? {}
      : { description: truncate(option.description, menuTextLimit) }),
  };
}

function button(token: string, action: string, label: string): ButtonBuilder {
  return new ButtonBuilder()
    .setCustomId(`${customIdPrefix}:${token}:${action}`)
    .setLabel(label)
    .setStyle(ButtonStyle.Primary);
}

function row(components: readonly MessageActionRowComponentBuilder[]): DiscordActionRow {
  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(...components);
}
