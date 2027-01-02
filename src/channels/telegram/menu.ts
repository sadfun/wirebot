/** What Telegram offers beside the message field: the bot's commands, and the button to its settings. */
import type { Api } from "grammy";
import type { BotCommand, BotCommandScope, MenuButton } from "grammy/types";
import { botCommands } from "../../core/commands.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";

const listed = (commands: typeof botCommands): readonly BotCommand[] =>
  commands.map(({ command, menuDescription }) => ({ command, description: menuDescription }));

const everyCommand = listed(botCommands);
const commandsAnywhere = listed(botCommands.filter(({ where }) => where === "anywhere"));

/** Telegram shows the list of the narrowest scope a chat is in; the default is for any other. */
const commandLists: readonly {
  readonly scope: BotCommandScope;
  readonly commands: readonly BotCommand[];
}[] = [
  { scope: { type: "default" }, commands: commandsAnywhere },
  { scope: { type: "all_group_chats" }, commands: commandsAnywhere },
  { scope: { type: "all_private_chats" }, commands: everyCommand },
];

/** The bot works without its lists of commands: a failure is logged. */
export async function registerCommands(api: Api, logger: Logger): Promise<void> {
  for (const { scope, commands } of commandLists) {
    await api.setMyCommands(commands, { scope }).catch((error: unknown) => {
      logger.warn("Could not register Telegram commands", {
        scope: scope.type,
        error: errorMessage(error),
      });
    });
  }
}

/** The owner's button opens the settings; everyone else's shows the commands. */
export async function registerMenuButton(
  api: Api,
  ownerId: number | undefined,
  miniAppUrl: string | undefined,
  logger: Logger,
): Promise<void> {
  const commands: MenuButton = { type: "commands" };
  const settings: MenuButton =
    miniAppUrl === undefined
      ? commands
      : { type: "web_app", text: "Settings", web_app: { url: miniAppUrl } };
  const buttons = [
    { menu_button: commands },
    ...(ownerId === undefined ? [] : [{ menu_button: settings, chat_id: ownerId }]),
  ];
  for (const button of buttons) {
    await api.setChatMenuButton(button).catch((error: unknown) => {
      logger.warn("Could not register the Telegram menu button", {
        button: button.menu_button.type,
        error: errorMessage(error),
      });
    });
  }
}
