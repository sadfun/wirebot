/**
 * Telegram's people and groups, for the owner to let in. A bot can search
 * neither: it knows those it met, whom the core keeps, and can ask of one by
 * its id, or of a public group by its @name.
 */
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { GrammyError } from "grammy";
import type { Chat } from "grammy/types";
import type { Directory, Known, Subject } from "../../core/access.js";
import { type FileSource, telegramFileUrl } from "./inbound-files.js";
import { personName } from "./names.js";

const pictureTimeoutMs = 10_000;

export class TelegramDirectory implements Directory {
  public readonly kinds = ["person", "chat"] as const;
  readonly #source: FileSource;

  public constructor(source: FileSource) {
    this.#source = source;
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

  private async chat(id: string): Promise<Known | undefined> {
    try {
      const chat = await this.#source.api.getChat(id);
      const known = knownChat(chat);
      if (known === undefined || chat.photo === undefined) return known;
      const picture = await this.picture(chat.photo.small_file_id).catch(() => undefined);
      return { ...known, picture };
    } catch (error) {
      // Telegram's word for a chat that is not there, and for one the bot is not in.
      if (error instanceof GrammyError && [400, 403].includes(error.error_code)) return undefined;
      throw error;
    }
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

/** A person or a group as the owner knows them; undefined for a channel, where nobody writes to a bot. */
export function knownChat(chat: Chat): Known | undefined {
  if (chat.type === "channel" || chat.is_direct_messages === true) return undefined;
  const id = String(chat.id);
  const detail = chat.username === undefined ? undefined : `@${chat.username}`;
  return chat.type === "private"
    ? { kind: "person", id, name: personName(chat), detail }
    : { kind: "chat", id, name: chat.title, detail };
}
