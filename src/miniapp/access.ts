/** What the web app's Access page shows and does: whom each messenger's owner lets in, and whom they could. */
import {
  type Access,
  type Directory,
  isSame,
  type Known,
  matching,
  type RuleKind,
  type Subject,
} from "../core/access.js";
import type { MessagingChannel } from "../core/channel.js";
import { kept, withTimeout } from "../shared/async.js";
import { trimOldest } from "../shared/collections.js";
import { BridgeError, errorMessage } from "../shared/errors.js";

export interface AccessView {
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

interface InMessenger {
  readonly messenger: string;
}

const shownAtOnce = 20;
const searchTimeoutMs = 20_000;
const lookUpTimeoutMs = 4_000;
const knownForMs = 10 * 60_000;

interface Messenger {
  readonly access: Access;
  readonly directory: Directory;
}

export class AccessController {
  readonly #messengers: ReadonlyMap<string, Messenger>;
  readonly #isolated: boolean;
  readonly #lookUps = new Map<string, () => Promise<Known | undefined>>();

  public constructor(channels: readonly MessagingChannel[], isolated: boolean) {
    this.#isolated = isolated;
    this.#messengers = new Map(
      channels.flatMap(({ name, access, directory }) =>
        access === undefined || directory === undefined ? [] : [[name, { access, directory }]],
      ),
    );
  }

  public async view(): Promise<AccessView> {
    const view = async ([messenger, { access, directory }]: [
      string,
      Messenger,
    ]): Promise<MessengerAccess> => {
      const { owner, fixed } = access;
      const rules = access.rules().filter((rule) => !fixed.some((other) => isSame(rule, other)));
      return {
        messenger,
        kinds: directory.kinds,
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
    const messengers = await Promise.all([...this.#messengers].map(view));
    return { isolated: this.#isolated, messengers };
  }

  public async search(messenger: string, words: string): Promise<readonly Known[]> {
    const { access, directory } = this.messenger(messenger);
    const candidates = (people: readonly Known[]): Known[] => {
      const rules = access.rules();
      const result: Known[] = [];
      for (const known of people) {
        if (known.kind === "person" && known.id === access.owner) continue;
        if (access.has(known.kind, known.id, rules)) continue;
        if (!result.some((other) => isSame(known, other))) result.push(known);
        if (result.length === shownAtOnce) break;
      }
      return result;
    };
    const met = candidates(matching(access.met(), words));
    const [found, lately] = await Promise.all([
      withTimeout(
        directory.search(words.trim()),
        searchTimeoutMs,
        "The messenger is still listing its people and channels. Try again in a minute.",
      ).catch((error: unknown) => {
        throw new BridgeError(`Could not search: ${errorMessage(error)}`);
      }),
      Promise.all(met.map(async (known) => await this.known(messenger, known))),
    ]);
    return candidates([...found, ...lately]);
  }

  public letIn({ messenger, ...known }: InMessenger & Known): void {
    const { access, directory } = this.messenger(messenger);
    if (!directory.kinds.includes(known.kind) || known.id === "*") {
      throw new BridgeError(`There is no ${known.kind} to let in there.`);
    }
    access.letIn(known);
  }

  public shutOut({ messenger, ...subject }: InMessenger & Subject): void {
    this.messenger(messenger).access.shutOut(subject);
  }

  /** What opens the messenger's own window, where the owner chooses whom to let in. */
  public async ask({
    messenger,
    kind,
  }: InMessenger & { readonly kind: RuleKind }): Promise<string> {
    const { directory } = this.messenger(messenger);
    if (directory.askOwner === undefined || !directory.kinds.includes(kind)) {
      throw new BridgeError(`${messenger} has no window to choose in.`);
    }
    return await directory.askOwner(kind);
  }

  private messenger(name: string): Messenger {
    const messenger = this.#messengers.get(name);
    if (messenger !== undefined) return messenger;
    throw new BridgeError("Wirebot has no bot in this messenger.");
  }

  /** A rule's subject as the messenger shows them now, or as they were called when it was made. */
  private async known(
    messenger: string,
    { kind, id, ...rule }: Subject & Partial<Known>,
  ): Promise<Known> {
    const key = `${messenger} ${kind} ${id}`;
    const lookUp =
      this.#lookUps.get(key) ??
      kept(knownForMs, async () => await this.messenger(messenger).directory.lookUp({ kind, id }));
    this.#lookUps.set(key, lookUp);
    trimOldest(this.#lookUps, 1_000);
    const known = await withTimeout(lookUp(), lookUpTimeoutMs, "Too slow").catch(() => undefined);
    return { name: id, ...rule, ...known, kind, id };
  }
}
