/** What the web app's Access page shows and does: whom each messenger's owner lets in, and whom they could. */
import { z } from "zod";
import {
  type Access,
  type Directory,
  isSame,
  type Known,
  matching,
  type RuleKind,
  ruleKinds,
  type Subject,
} from "../core/access.js";
import type { MessagingChannel } from "../core/channel.js";
import { kept, withTimeout } from "../shared/async.js";
import { BridgeError, errorMessage } from "../shared/errors.js";

export interface AccessView {
  /** Whether the agents are kept from the file this is in, as they are in the container. */
  readonly isolated: boolean;
  readonly messengers: readonly MessengerAccess[];
}

export interface MessengerAccess {
  readonly messenger: string;
  readonly owner: Known | undefined;
  readonly kinds: readonly RuleKind[];
  /** Whom the configuration lets in is `fixed`: only it can change that. */
  readonly rules: readonly (Known & { readonly fixed: boolean })[];
}

const ruleSchema = z.strictObject({
  messenger: z.string(),
  kind: z.enum(ruleKinds),
  id: z.string().min(1).max(64),
  name: z.string().max(500),
});

const shownAtOnce = 20;
const searchTimeoutMs = 20_000;
/** A page does not wait long for names and pictures: without them it shows what the rules say. */
const lookUpTimeoutMs = 4_000;
const knownForMs = 10 * 60_000;

export class AccessController {
  readonly #access: Access;
  readonly #directories: ReadonlyMap<string, Directory>;
  readonly #isolated: boolean;
  readonly #lookUps = new Map<string, () => Promise<Known | undefined>>();

  public constructor(access: Access, channels: readonly MessagingChannel[], isolated: boolean) {
    this.#access = access;
    this.#isolated = isolated;
    this.#directories = new Map(
      channels.flatMap(({ name, directory }) =>
        directory === undefined ? [] : [[name, directory]],
      ),
    );
  }

  public async view(): Promise<AccessView> {
    const view = async ([messenger, { kinds }]: [string, Directory]): Promise<MessengerAccess> => {
      const owner = this.#access.ownerOf(messenger);
      const fixed = this.#access.configured(messenger);
      const rules = this.#access
        .rules(messenger)
        .filter((rule) => !fixed.some((other) => isSame(rule, other)));
      return {
        messenger,
        kinds,
        owner:
          owner === undefined
            ? undefined
            : await this.known(messenger, { kind: "person", id: owner }),
        rules: await Promise.all([
          ...fixed.map(async (rule) => ({ ...(await this.known(messenger, rule)), fixed: true })),
          ...rules.map(async (rule) => ({ ...(await this.known(messenger, rule)), fixed: false })),
        ]),
      };
    };
    const messengers = await Promise.all([...this.#directories].map(view));
    return { isolated: this.#isolated, messengers };
  }

  /** Whom the owner could let in besides: of those the messenger finds, and of those the bot met. */
  public async search(messenger: string, words: string): Promise<readonly Known[]> {
    const isNew = (known: Known): boolean =>
      !this.#access.isLetIn(messenger, known) &&
      !(known.kind === "person" && known.id === this.#access.ownerOf(messenger));
    const met = matching(this.#access.met(messenger).filter(isNew), words).slice(0, shownAtOnce);
    const [found, lately] = await Promise.all([
      withTimeout(
        this.directory(messenger).search(words.trim()),
        searchTimeoutMs,
        "The messenger is still listing its people and channels. Try again in a minute.",
      ).catch((error: unknown) => {
        throw new BridgeError(`Could not search: ${errorMessage(error)}`, "SEARCH_FAILED");
      }),
      Promise.all(met.map(async (known) => await this.known(messenger, known))),
    ]);
    return [...found, ...lately]
      .filter(
        (known, index, all) =>
          all.findIndex((other) => isSame(known, other)) === index && isNew(known),
      )
      .slice(0, shownAtOnce);
  }

  public letIn(input: unknown): void {
    const { messenger, ...known } = ruleSchema.parse(input);
    if (!this.directory(messenger).kinds.includes(known.kind)) {
      throw new BridgeError(`There is no ${known.kind} to let in there.`, "INVALID_ACCESS_RULE");
    }
    this.#access.letIn(messenger, known);
  }

  public shutOut(input: unknown): void {
    const { messenger, ...known } = ruleSchema.parse(input);
    this.#access.shutOut(messenger, known);
  }

  private directory(messenger: string): Directory {
    const directory = this.#directories.get(messenger);
    if (directory !== undefined) return directory;
    throw new BridgeError("Wirebot has no bot in this messenger.", "INVALID_ACCESS_RULE");
  }

  /** A rule's subject as the messenger shows them now, or as they were called when it was made. */
  private async known(
    messenger: string,
    { kind, id, ...rule }: Subject & Partial<Known>,
  ): Promise<Known> {
    const key = `${messenger} ${kind} ${id}`;
    const lookUp =
      this.#lookUps.get(key) ??
      kept(knownForMs, async () => await this.directory(messenger).lookUp({ kind, id }));
    this.#lookUps.set(key, lookUp);
    const known = await withTimeout(lookUp(), lookUpTimeoutMs, "Too slow").catch(() => undefined);
    return { name: id, ...rule, ...known, kind, id };
  }
}
