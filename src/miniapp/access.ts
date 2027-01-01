/**
 * Whom the owner lets in, as the web app shows it and changes it: each
 * messenger's owner and rules, by the names and pictures they have there now,
 * and those who could be let in.
 */
import { z } from "zod";
import {
  type Access,
  type Directory,
  isSame,
  type Known,
  type RuleKind,
  ruleKinds,
  type Subject,
} from "../core/access.js";
import type { MessagingChannel } from "../core/channel.js";
import type { Keeping } from "../shared/apart.js";
import { withTimeout } from "../shared/async.js";
import { BridgeError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";

export interface AccessView {
  /** How far the agents are kept from Wirebot's own data, this list included. */
  readonly keeping: Keeping;
  readonly messengers: readonly MessengerAccess[];
}

export interface MessengerAccess {
  /** `telegram`, `slack` or `discord`. */
  readonly id: string;
  readonly connected: boolean;
  /** Undefined while the configuration names nobody. */
  readonly owner: Known | undefined;
  /** What a rule may be for there. */
  readonly kinds: readonly RuleKind[];
  /** Those of them the messenger's own app can ask the owner for. */
  readonly asks: readonly RuleKind[];
  readonly rules: readonly ShownRule[];
}

export interface ShownRule extends Known {
  /** It is in Wirebot's configuration, which only a restart reads again. */
  readonly fixed: boolean;
}

export interface AccessControllerOptions {
  readonly access: Access;
  readonly channels: readonly MessagingChannel[];
  readonly isConnected: (messenger: string) => boolean;
  readonly keeping: Keeping;
  readonly logger: Logger;
}

/** How long a page waits for a messenger to say who someone is; then it shows what Wirebot remembers. */
const lookUpMs = 4_000;
const searchMs = 8_000;
const foundLimit = 20;

const subjectSchema = z.strictObject({
  messenger: z.string().max(20),
  kind: z.enum(ruleKinds),
  id: z.string().trim().min(1).max(64),
});
const ruleSchema = subjectSchema.extend({ name: z.string().max(400).default("") });
const askSchema = subjectSchema.omit({ id: true });

export class AccessController {
  readonly #options: AccessControllerOptions;

  public constructor(options: AccessControllerOptions) {
    this.#options = options;
  }

  public async view(): Promise<AccessView> {
    const { channels, keeping } = this.#options;
    return {
      keeping,
      messengers: await Promise.all(channels.map(async (channel) => await this.shown(channel))),
    };
  }

  /** Those who could be let in, the likeliest first: whom the messenger finds, and whom the bot met. */
  public async search(messenger: string, words: string): Promise<readonly Known[]> {
    const { access, logger } = this.#options;
    const directory = this.directory(messenger);
    const newcomers = access
      .newcomers(messenger, words)
      .toSorted((left, right) => rank(left, words) - rank(right, words))
      .slice(0, foundLimit);
    const [met, found] = await Promise.all([
      Promise.all(newcomers.map(async (known) => await this.known(directory, known))),
      withTimeout(directory.search(words), searchMs, `Searching ${messenger}`).catch(
        (error: unknown) => {
          logger.warn("A messenger did not search its people and places", { messenger, error });
          if (newcomers.length > 0) return [];
          throw new BridgeError("The messenger did not answer. Try again.", "MESSENGER_SILENT");
        },
      ),
    ]);
    const owner = access.ownerOf(messenger);
    const others = [
      ...met.map((known) => ({ known, rank: rank(known, words) })),
      // The messenger may have found them by a name that is not shown.
      ...found.map((known) => ({ known, rank: Math.min(rank(known, words), 1) })),
    ]
      .toSorted((left, right) => left.rank - right.rank)
      .map(({ known }) => known)
      .filter(
        (known, index, all) =>
          !(known.kind === "person" && known.id === owner) &&
          all.findIndex((other) => isSame(known, other)) === index,
      );
    const letIn = [...access.configured(messenger), ...access.rules(messenger)];
    return others
      .filter((known) => !letIn.some((subject) => isSame(subject, known)))
      .slice(0, foundLimit);
  }

  public async letIn(input: unknown): Promise<AccessView> {
    const { messenger, kind, id, name } = ruleSchema.parse(input);
    const directory = this.directory(messenger);
    if (!directory.kinds.includes(kind)) {
      throw new BridgeError(`${messenger} has no ${kind} to let in.`, "INVALID_ACCESS_RULE");
    }
    // Before anything is waited for: what is asked from now on is answered with them on the list.
    this.#options.access.letIn(messenger, [{ kind, id, name }]);
    this.#options.logger.info("The owner let someone in", { messenger, kind, id });
    return await this.view();
  }

  public async shutOut(input: unknown): Promise<AccessView> {
    const { messenger, ...subject } = subjectSchema.parse(input);
    this.#options.access.shutOut(messenger, subject);
    this.#options.logger.info("The owner took back whom they let in", { messenger, ...subject });
    return await this.view();
  }

  /** What the messenger's own app needs, open now, to ask the owner whom to let in. */
  public async ask(input: unknown): Promise<{ readonly request: string }> {
    const { messenger, kind } = askSchema.parse(input);
    const directory = this.directory(messenger);
    if (directory.ask === undefined) {
      throw new BridgeError(`${messenger} cannot ask whom to let in.`, "INVALID_ACCESS_RULE");
    }
    return { request: await directory.ask(kind) };
  }

  private async shown(channel: MessagingChannel): Promise<MessengerAccess> {
    const { access, isConnected } = this.#options;
    const { name: messenger, directory } = channel;
    const owner = access.ownerOf(messenger);
    const kinds = directory?.kinds ?? [];
    const rule = async (subject: Subject & { name?: string }, fixed: boolean) => ({
      ...(await this.known(directory, { ...subject, name: subject.name ?? subject.id })),
      fixed,
    });
    return {
      id: messenger,
      connected: isConnected(messenger),
      owner:
        owner === undefined
          ? undefined
          : await this.known(directory, { kind: "person", id: owner, name: owner }),
      kinds,
      asks: directory?.ask === undefined ? [] : kinds,
      rules: await Promise.all([
        ...access.configured(messenger).map(async (subject) => await rule(subject, true)),
        ...access.rules(messenger).map(async (subject) => await rule(subject, false)),
      ]),
    };
  }

  /** How someone is known now; as `remembered` while the messenger does not say. */
  private async known(directory: Directory | undefined, remembered: Known): Promise<Known> {
    if (directory === undefined) return remembered;
    const { kind, id } = remembered;
    const now = await withTimeout(directory.lookUp({ kind, id }), lookUpMs, "Looking someone up")
      // Not worth a line each time a page is opened: the connector says itself when it is down.
      .catch(() => undefined);
    return now === undefined ? remembered : { ...remembered, ...now, kind, id };
  }

  private directory(messenger: string): Directory {
    const channel = this.#options.channels.find(({ name }) => name === messenger);
    if (channel?.directory === undefined) {
      throw new BridgeError(`Wirebot is not in ${messenger}.`, "INVALID_ACCESS_RULE");
    }
    return channel.directory;
  }
}

/** How like the words someone's names are: 0 with these whole, 1 with a word that begins so, 2 otherwise. */
function rank({ id, name, detail = "" }: Known, words: string): number {
  // After the handle a detail says other things, as a job.
  const names = [name, /^@\S+/u.exec(detail)?.[0] ?? "", id].map(spaced);
  const sought = spaced(words);
  if (names.some((one) => one.includes(sought))) return 0;
  return names.some((one) => one.includes(sought.trimEnd())) ? 1 : 2;
}

/** The words of a text alone, with a space on both sides of each. */
function spaced(text: string): string {
  return ` ${text.toLowerCase()} `.replaceAll(/[^\p{L}\p{M}\p{N}]+/gu, " ");
}
