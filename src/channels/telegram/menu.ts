/** What Telegram offers beside the message field: the bot's commands, and to its owner a button to the settings. */
import type { Api } from "grammy";
import type { BotCommand, BotCommandScope, MenuButton } from "grammy/types";
import type { Admission } from "../../core/access.js";
import { commandsFor } from "../../core/commands.js";
import { miniAppKey } from "../../miniapp/auth.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";

/** Telegram shows the list of the narrowest scope a chat is in; the default is for any other. */
const everyonesScopes = ["default", "all_group_chats", "all_private_chats"] as const;

/** The bot works without any of it: what Telegram refuses is logged, and holds nothing up. */
export class TelegramMenu {
  readonly #api: Api;
  readonly #botToken: string;
  readonly #admission: Admission;
  readonly #logger: Logger;
  #settingsUrl: string | undefined;
  /** What the owner's chat is still to get: Telegram takes nothing for it before they write to the bot. */
  readonly #owed = { commands: false, button: false };

  public constructor(api: Api, botToken: string, admission: Admission, logger: Logger) {
    this.#api = api;
    this.#botToken = botToken;
    this.#admission = admission;
    this.#logger = logger;
  }

  /** Set the lists of commands that are not as they should be. */
  public async listCommands(): Promise<void> {
    for (const type of everyonesScopes) await this.list({ type }, false);
    await this.listOwnersCommands();
  }

  /**
   * Point the owner's button at the web app, or at the commands while there is
   * none. Its address has a key that is the owner's alone to know, so everyone
   * else has the button of the commands.
   */
  public async webAppAt(url: string | undefined): Promise<void> {
    const { owner, subjects } = this.#admission;
    this.#settingsUrl =
      url === undefined || owner === undefined
        ? undefined
        : `${url}/miniapp?key=${miniAppKey(this.#botToken, owner)}`;
    await this.point(undefined, { type: "commands" });
    for (const { kind, id } of subjects) {
      if (kind !== "person" || id === owner) continue;
      // A former owner has the owner's button and commands, and an older Wirebot gave everyone the
      // button. Telegram takes neither back from those who never wrote to the bot.
      const everyones = { chat_id: Number(id), menu_button: { type: "default" } } as const;
      await this.#api.setChatMenuButton(everyones).catch(() => undefined);
      const scope = { type: "chat", chat_id: Number(id) } as const;
      await this.#api.deleteMyCommands({ scope }).catch(() => undefined);
    }
    await this.pointOwners();
  }

  /** The owner wrote to the bot: their chat takes what it did not before. */
  public async ownerWrote(): Promise<void> {
    if (this.#owed.commands) await this.listOwnersCommands();
    if (this.#owed.button) await this.pointOwners();
  }

  private async listOwnersCommands(): Promise<void> {
    const { owner } = this.#admission;
    if (owner === undefined) return;
    this.#owed.commands = !(await this.list({ type: "chat", chat_id: Number(owner) }, true));
  }

  private async pointOwners(): Promise<void> {
    const { owner } = this.#admission;
    if (owner === undefined) return;
    const url = this.#settingsUrl;
    const button: MenuButton =
      url === undefined
        ? { type: "default" }
        : { type: "web_app", text: "Settings", web_app: { url } };
    this.#owed.button = !(await this.point(owner, button));
  }

  /** Resolves with whether the list is as it should be. */
  private async list(scope: BotCommandScope, isOwner: boolean): Promise<boolean> {
    const commands = commandsFor(isOwner).map(({ command, menuDescription }) => ({
      command,
      description: menuDescription,
    }));
    try {
      if (isSameList(await this.#api.getMyCommands({ scope }), commands)) return true;
      await this.#api.setMyCommands(commands, { scope });
      this.#logger.info("Telegram commands registered", { scope: scope.type });
      return true;
    } catch (error) {
      this.#logger.warn("Could not register Telegram commands", {
        scope: scope.type,
        error: errorMessage(error),
      });
      return false;
    }
  }

  /** Set the button of a chat, or of every chat without one of its own; resolves with whether it is set. */
  private async point(chatId: string | undefined, button: MenuButton): Promise<boolean> {
    const log = { chat: chatId === undefined ? "default" : "owner", button: button.type };
    try {
      await this.#api.setChatMenuButton({
        menu_button: button,
        ...(chatId === undefined ? {} : { chat_id: Number(chatId) }),
      });
      this.#logger.info("Telegram menu button registered", log);
      return true;
    } catch (error) {
      this.#logger.warn("Could not register a Telegram menu button", {
        ...log,
        error: errorMessage(error),
      });
      return false;
    }
  }
}

function isSameList(left: readonly BotCommand[], right: readonly BotCommand[]): boolean {
  return (
    left.length === right.length &&
    left.every(
      ({ command, description }, index) =>
        command === right[index]?.command && description === right[index].description,
    )
  );
}
