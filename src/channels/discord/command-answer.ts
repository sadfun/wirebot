/**
 * The place Discord holds for a command's answer ("Wirebot is thinking…").
 * The command's first answer goes there. Everything after it is an ordinary
 * message, since the place is good for 15 minutes only and work may take
 * longer.
 */
import { type ChatInputCommandInteraction, MessageFlags } from "discord.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import type { DiscordActionRow } from "./api.js";

export class CommandAnswer {
  readonly #interaction: ChatInputCommandInteraction;
  /** Only the person who ran the command sees the answer, and it goes when they close Discord. */
  readonly #hidden: boolean;
  readonly #logger: Logger;
  #waiting = true;

  private constructor(interaction: ChatInputCommandInteraction, hidden: boolean, logger: Logger) {
    this.#interaction = interaction;
    this.#hidden = hidden;
    this.#logger = logger;
  }

  /** Discord takes the command for failed unless this is done within 3 seconds. */
  public static async hold(
    interaction: ChatInputCommandInteraction,
    hidden: boolean,
    logger: Logger,
  ): Promise<CommandAnswer> {
    await interaction.deferReply(hidden ? { flags: MessageFlags.Ephemeral } : {});
    return new CommandAnswer(interaction, hidden, logger);
  }

  /** Whether the answer is still to come, and only the person is to see it. */
  public get isForOneAlone(): boolean {
    return this.#hidden && this.#waiting;
  }

  /** Answer with a text, in as many messages as it takes; false when the place is taken or gone. */
  public async text(
    parts: readonly string[],
    components: readonly DiscordActionRow[] | undefined,
  ): Promise<boolean> {
    const [first, ...rest] = parts;
    if (first === undefined || !this.take()) return false;
    if ((await this.fill(first, rest.length === 0 ? components : undefined)) === undefined) {
      return false;
    }
    for (const [index, content] of rest.entries()) {
      await this.#interaction.followUp({
        content,
        flags: this.#hidden
          ? [MessageFlags.SuppressEmbeds, MessageFlags.Ephemeral]
          : MessageFlags.SuppressEmbeds,
        ...(index === rest.length - 1 && components !== undefined ? { components } : {}),
      });
    }
    return true;
  }

  /**
   * Ask in it, and return the message's id. A question waits as long as it
   * takes, so it does not go where only an open app shows it: undefined then,
   * as when the place is taken.
   */
  public async question(
    content: string,
    components: readonly DiscordActionRow[] | undefined,
  ): Promise<string | undefined> {
    if (this.#hidden) await this.dismiss();
    return this.take() ? await this.fill(content, components) : undefined;
  }

  /** Give the place up, when nothing is to go there. */
  public async dismiss(): Promise<void> {
    if (!this.take()) return;
    await this.#interaction.deleteReply().catch((error: unknown) => {
      this.#logger.debug("Could not take back a command's place", { error: errorMessage(error) });
    });
  }

  private take(): boolean {
    const waiting = this.#waiting;
    this.#waiting = false;
    return waiting;
  }

  private async fill(
    content: string,
    components: readonly DiscordActionRow[] | undefined,
  ): Promise<string | undefined> {
    try {
      const sent = await this.#interaction.editReply({
        content,
        flags: MessageFlags.SuppressEmbeds,
        ...(components === undefined ? {} : { components }),
      });
      return sent.id;
    } catch (error) {
      this.#logger.warn("Could not answer a command in its place", { error: errorMessage(error) });
      return undefined;
    }
  }
}
