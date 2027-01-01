/**
 * Telegram's people and groups, for the owner to let in. A bot cannot search
 * them: it knows them by their ids, and a public group by its @name. The
 * owner's own app can, and asks them for the bot (`ask`).
 */
import { randomInt } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { GrammyError } from "grammy";
import type { KeyboardButton, Message } from "grammy/types";
import type {
  AccessRule,
  Admission,
  Directory,
  Known,
  RuleKind,
  Subject,
} from "../../core/access.js";
import { trimInsertionOrderedMap } from "../../shared/collections.js";
import { BridgeError, errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { type FileSource, telegramFileUrl } from "./inbound-files.js";
import { handle, personName } from "./names.js";

/** An id as it is typed whole: a person's, or a group's, which begins with a minus. */
const wholeId = /^(?:[1-9]\d{4,15}|-[1-9]\d{4,15})$/u;
const publicName = /^@[a-z]\w{3,31}$/iu;

/** How long someone is shown as they were last looked up. */
const knownForMs = 60 * 60_000;
const knownLimit = 200;
/** Telegram's small pictures are about a tenth of it. */
const pictureLimit = 100_000;
const pictureTimeoutMs = 10_000;
/** How long the owner has to pick, from when the web app asked. */
const askedForMs = 15 * 60_000;

/** What the owner is asked for in their own app, and until when the answer counts. */
interface Asked {
  readonly kind: RuleKind;
  readonly until: number;
}

interface Picked {
  readonly requestId: number;
  readonly kind: RuleKind;
  readonly rules: readonly AccessRule[];
}

export class TelegramDirectory implements Directory {
  public readonly kinds = ["person", "chat"] as const;
  readonly #source: FileSource;
  readonly #admission: Admission;
  readonly #logger: Logger;
  readonly #known = new Map<
    string,
    Readonly<{ until: number; known: Promise<Known | undefined> }>
  >();
  /** What the owner was asked and has not answered, by the request's id. */
  readonly #asked = new Map<number, Asked>();

  public constructor(source: FileSource, admission: Admission, logger: Logger) {
    this.#source = source;
    this.#admission = admission;
    this.#logger = logger;
  }

  /** Whom an id or a public group's @name names; those the bot met are the core's to add. */
  public async search(words: string): Promise<readonly Known[]> {
    if (publicName.test(words)) {
      const group = await this.chat(words);
      return group?.kind === "chat" ? [group] : [];
    }
    if (!wholeId.test(words)) return [];
    const kind = words.startsWith("-") ? "chat" : "person";
    const known = await this.lookUp({ kind, id: words });
    if (known !== undefined) return [known];
    return kind === "person"
      ? [{ kind, id: words, name: words, detail: "Has not written to the bot yet" }]
      : [];
  }

  public async lookUp({ kind, id }: Subject): Promise<Known | undefined> {
    if (!/^-?\d+$/u.test(id)) return undefined;
    const known = await this.remembered(id);
    return known?.kind === kind ? known : undefined;
  }

  /**
   * Have Telegram's app show the owner their own people or groups to pick from.
   * The app needs the id this resolves with; what they pick comes as a message
   * of theirs (`isAnswer`).
   */
  public async ask(kind: RuleKind): Promise<string> {
    const { owner } = this.#admission;
    if (owner === undefined || (kind !== "person" && kind !== "chat")) {
      throw new BridgeError("There is nobody in Telegram to ask for it.", "INVALID_ACCESS_RULE");
    }
    // Not to be guessed: an agent can have the bot post such a button too, under any other words.
    const requestId = randomInt(1, 2 ** 31);
    const button = requestButton(kind, requestId);
    const { id } = await this.#source.api.savePreparedKeyboardButton(Number(owner), button);
    for (const [other, { until }] of this.#asked) {
      if (until <= Date.now()) this.#asked.delete(other);
    }
    this.#asked.set(requestId, { kind, until: Date.now() + askedForMs });
    return id;
  }

  /** Whether a message is the owner's answer to what they were asked, and so lets in whom it names. */
  public isAnswer(message: Message): boolean {
    const picked = pickedIn(message);
    const asked = picked === undefined ? undefined : this.#asked.get(picked.requestId);
    return (
      asked !== undefined &&
      asked.kind === picked?.kind &&
      asked.until > Date.now() &&
      String(message.from?.id) === this.#admission.owner &&
      String(message.chat.id) === this.#admission.owner
    );
  }

  /** Let in whom the owner picked, if they were asked, and say so. What was asked once takes one answer. */
  public async take(message: Message): Promise<void> {
    const picked = pickedIn(message);
    if (picked === undefined || !this.isAnswer(message)) return;
    const { requestId, kind, rules } = picked;
    this.#admission.letIn(rules);
    this.#asked.delete(requestId);
    this.#logger.info("The owner let someone in", { kind, ids: rules.map(({ id }) => id) });
    const names = rules.map(({ name }) => name).join(", ");
    await this.#source.api
      .sendMessage(message.chat.id, `Let in: ${kind === "chat" ? "everyone in " : ""}${names}.`)
      .catch((error: unknown) => {
        this.#logger.warn("Could not confirm whom the owner let in", {
          error: errorMessage(error),
        });
      });
  }

  /** As Telegram said within the hour, or says now. */
  private async remembered(id: string): Promise<Known | undefined> {
    const kept = this.#known.get(id);
    if (kept !== undefined && kept.until > Date.now()) return await kept.known;
    const known = this.chat(id);
    this.#known.delete(id);
    this.#known.set(id, { known, until: Date.now() + knownForMs });
    trimInsertionOrderedMap(this.#known, knownLimit);
    let found: Known | undefined;
    try {
      found = await known;
      return found;
    } finally {
      // Whoever Telegram does not show now may write to the bot next.
      if (found === undefined) this.#known.delete(id);
    }
  }

  /** Someone or a group by an id or a public @name; undefined when Telegram shows the bot none. */
  private async chat(id: string): Promise<Known | undefined> {
    const { api } = this.#source;
    try {
      const chat = await api.getChat(id);
      if (chat.type === "channel" || chat.is_direct_messages === true) return undefined;
      const picture = await this.picture(chat.id, chat.photo?.small_file_id).catch(() => undefined);
      const shown = { id: String(chat.id), ...(picture === undefined ? {} : { picture }) };
      if (chat.type === "private") {
        return { ...shown, kind: "person", name: personName(chat), ...handle(chat.username) };
      }
      const detail =
        chat.username === undefined
          ? { detail: `${await api.getChatMemberCount(chat.id)} members` }
          : handle(chat.username);
      return { ...shown, kind: "chat", name: chat.title, ...detail };
    } catch (error) {
      // Telegram's word for a chat that is not there, and for one the bot is not in.
      if (error instanceof GrammyError && [400, 403].includes(error.error_code)) return undefined;
      throw error;
    }
  }

  /** A small picture itself, not where it is: its address has the bot's token in it. */
  private async picture(
    chatId: number,
    chatPhoto: string | undefined,
  ): Promise<string | undefined> {
    const { api } = this.#source;
    const fileId = chatPhoto ?? (chatId > 0 ? await this.profilePhoto(chatId) : undefined);
    if (fileId === undefined) return undefined;
    const { file_path: path, file_size: size = 0 } = await api.getFile(fileId);
    if (path === undefined || size > pictureLimit) return undefined;
    const bytes = isAbsolute(path) ? await readFile(path) : await this.download(path);
    if (bytes === undefined || bytes.length > pictureLimit) return undefined;
    return `data:image/jpeg;base64,${bytes.toString("base64")}`;
  }

  /** A person's latest picture, for one whose chat shows none. */
  private async profilePhoto(userId: number): Promise<string | undefined> {
    const { photos } = await this.#source.api.getUserProfilePhotos(userId, { limit: 1 });
    // Its sizes go from the smallest up.
    return photos[0]?.[0]?.file_id;
  }

  private async download(path: string): Promise<Buffer | undefined> {
    const response = await fetch(telegramFileUrl(this.#source, path), {
      signal: AbortSignal.timeout(pictureTimeoutMs),
    });
    return response.ok ? Buffer.from(await response.arrayBuffer()) : undefined;
  }
}

function requestButton(
  kind: "person" | "chat",
  requestId: number,
): KeyboardButton.RequestUsersButton | KeyboardButton.RequestChatButton {
  return kind === "person"
    ? {
        text: "Choose people",
        request_users: {
          request_id: requestId,
          user_is_bot: false,
          max_quantity: 10,
          request_name: true,
          request_username: true,
        },
      }
    : {
        text: "Choose a group",
        request_chat: {
          request_id: requestId,
          chat_is_channel: false,
          bot_is_member: true,
          request_title: true,
        },
      };
}

/** Whom a message names that Telegram sends when a person picked people or a chat for the bot. */
function pickedIn({ users_shared: people, chat_shared: group }: Message): Picked | undefined {
  if (people !== undefined) {
    const rules = people.users.map(
      ({ user_id: id, first_name: first, last_name: last, username }): AccessRule => ({
        kind: "person",
        id: String(id),
        name: [first, last].filter(Boolean).join(" ") || username || String(id),
      }),
    );
    return { requestId: people.request_id, kind: "person", rules };
  }
  if (group === undefined) return undefined;
  const id = String(group.chat_id);
  return {
    requestId: group.request_id,
    kind: "chat",
    rules: [{ kind: "chat", id, name: group.title ?? id }],
  };
}
