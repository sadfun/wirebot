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

/** Set the lists that are not as they should be. The bot works without them: a failure is logged. */
export async function registerCommands(api: Api, logger: Logger): Promise<void> {
  for (const { scope, commands } of commandLists) {
    try {
      if (isSameList(await api.getMyCommands({ scope }), commands)) continue;
      await api.setMyCommands(commands, { scope });
      logger.info("Telegram commands registered", { scope: scope.type });
    } catch (error) {
      logger.warn("Could not register Telegram commands", {
        scope: scope.type,
        error: errorMessage(error),
      });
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
  const scopes = ownerId === undefined ? [undefined] : [undefined, ownerId];
  let configuredScopes = 0;

  for (const chatId of scopes) {
    try {
      await api.setChatMenuButton({
        menu_button: chatId === undefined ? commands : settings,
        ...(chatId === undefined ? {} : { chat_id: chatId }),
      });
      configuredScopes += 1;
    } catch (error) {
      logger.warn("Could not register the Telegram Mini App menu button", {
        scope: chatId === undefined ? "default" : "private-chat",
        ...(chatId === undefined ? {} : { chatId }),
        error: errorMessage(error),
      });
    }
  }

  logger.info("Telegram menu button registered", {
    miniAppEnabled: miniAppUrl !== undefined,
    configuredScopes,
    totalScopes: scopes.length,
  });
}
