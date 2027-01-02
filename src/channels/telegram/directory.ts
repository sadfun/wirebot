/**
 * Telegram's people and groups, for the owner to let in. A bot can search
 * neither: it knows those it met, whom the core keeps, and can ask of one by
 * its id, or of a public group by its @name. The owner's own contacts and
 * groups are in a window of Telegram's, which the web app opens.
 */
import { randomInt } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { GrammyError } from "grammy";
import type { Chat, KeyboardButton, Message } from "grammy/types";
import type { Admission, Directory, Known, RuleKind, Subject } from "../../core/access.js";
import { type FileSource, telegramFileUrl } from "./inbound-files.js";
import { personName } from "./names.js";

const pictureTimeoutMs = 10_000;

export class TelegramDirectory implements Directory {
  public readonly kinds = ["person", "chat"] as const;
  readonly #source: FileSource;
  readonly #admission: Admission;
  /** The window prepared last. Not to be guessed: an agent can have the bot ask for people too. */
  #asked: number | undefined;

  public constructor(source: FileSource, admission: Admission) {
    this.#source = source;
    this.#admission = admission;
  }

  public async search(words: string): Promise<readonly Known[]> {
    if (/^@[a-z]\w{3,31}$/iu.test(words)) {
      const found = await this.chat(words);
      return found === undefined ? [] : [found];
    }
    if (!/^-?[1-9]\d{4,15}$/u.test(words)) return [];
    const found = await this.chat(words);
    if (found !== undefined) return [found];
    // Telegram shows a bot only who wrote to it, and the owner may know the id of one who did not yet.
    return words.startsWith("-")
      ? []
      : [{ kind: "person", id: words, name: words, detail: "Has not written to the bot yet" }];
  }

  public async lookUp({ id }: Subject): Promise<Known | undefined> {
    return await this.chat(id);
  }

  public async askOwner(kind: RuleKind): Promise<string> {
    const requestId = randomInt(1, 2 ** 31);
    const { id } = await this.#source.api.savePreparedKeyboardButton(
      Number(this.#admission.owner),
      requestButton(kind, requestId),
    );
    this.#asked = requestId;
    return id;
  }

  /** Let in whom a message of the owner's names, if it answers what `askOwner` prepared; says whether it does. */
  public take({ from, chat, users_shared: people, chat_shared: group }: Message): boolean {
    const { owner } = this.#admission;
    const requestId = people?.request_id ?? group?.request_id;
    if (requestId === undefined || requestId !== this.#asked) return false;
    if (String(from?.id) !== owner || String(chat.id) !== owner) return false;
    this.#asked = undefined;
    for (const { user_id, first_name = "", last_name, username } of people?.users ?? []) {
      const id = String(user_id);
      const name = [first_name, last_name].filter(Boolean).join(" ") || username || id;
      if (id !== owner) this.#admission.letIn({ kind: "person", id, name });
    }
    if (group !== undefined) {
      const id = String(group.chat_id);
      this.#admission.letIn({ kind: "chat", id, name: group.title ?? id });
    }
    return true;
  }

  private async chat(id: string): Promise<Known | undefined> {
    const { api } = this.#source;
    try {
      const chat = await api.getChat(id);
      const known = knownChat(chat);
      if (known === undefined) return undefined;
      const { kind, detail = kind === "chat" ? await this.members(chat.id) : undefined } = known;
      const photo = chat.photo?.small_file_id;
      const picture = photo && (await this.picture(photo).catch(() => undefined));
      return { ...known, detail, picture };
    } catch (error) {
      // Telegram's word for a chat that is not there, and for one the bot is not in.
      if (error instanceof GrammyError && [400, 403].includes(error.error_code)) return undefined;
      throw error;
    }
  }

  private async members(chatId: number): Promise<string | undefined> {
    const count = await this.#source.api.getChatMemberCount(chatId).catch(() => undefined);
    return count === undefined ? undefined : `${count} members`;
  }

  /** The picture itself, not where it is: its address has the bot's token in it. */
  private async picture(fileId: string): Promise<string | undefined> {
    const { file_path: path } = await this.#source.api.getFile(fileId);
    if (path === undefined) return undefined;
    const signal = AbortSignal.timeout(pictureTimeoutMs);
    const bytes = isAbsolute(path)
      ? await readFile(path)
      : Buffer.from(
          await (await fetch(telegramFileUrl(this.#source, path), { signal })).arrayBuffer(),
        );
    return `data:image/jpeg;base64,${bytes.toString("base64")}`;
  }
}

function requestButton(
  kind: RuleKind,
  requestId: number,
): KeyboardButton.RequestUsersButton | KeyboardButton.RequestChatButton {
  const request = { request_id: requestId };
  if (kind === "person") {
    const names = { request_name: true, request_username: true };
    const users = { ...request, ...names, user_is_bot: false, max_quantity: 10 };
    return { text: "Choose people", request_users: users };
  }
  const chat = { ...request, chat_is_channel: false, bot_is_member: true, request_title: true };
  return { text: "Choose a group", request_chat: chat };
}

/** A person or a group as the owner knows them; undefined for a channel, where nobody writes to a bot. */
export function knownChat(chat: Chat): Known | undefined {
  if (chat.type === "channel" || chat.is_direct_messages === true) return undefined;
  const id = String(chat.id);
  const detail = chat.username === undefined ? undefined : `@${chat.username}`;
  return chat.type === "private"
    ? { kind: "person", id, name: personName(chat), detail }
    : { kind: "chat", id, name: chat.title, detail };
}
