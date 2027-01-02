/** Each messenger has one owner. A rule grants access to a person anywhere or to everyone in a place. */
import type { Database } from "../storage/database.js";
import type { AccessRule, WirebotSettingsStore } from "./settings-store.js";

export const ruleKinds = ["person", "chat", "channel", "server", "workspace"] as const;
export type RuleKind = (typeof ruleKinds)[number];

/** The workspace the bot is in, for a configuration that does not know its id. */
export const wholeWorkspace = "*";

export interface Subject {
  readonly kind: RuleKind;
  readonly id: string;
}

export interface Known extends Subject {
  readonly name: string;
  /** What tells them from another of the same name, such as `@anna` or a channel's server. */
  readonly detail?: string | undefined;
  /** An https address, or the picture itself as a data one. */
  readonly picture?: string | undefined;
}

export interface ConfiguredAccess {
  /** Undefined where a configuration from before 0.7 let a whole workspace in and named nobody. */
  readonly owner: string | undefined;
  /** Whom it lets in besides, whatever the owner's rules are. */
  readonly letIn: readonly Subject[];
}

export interface Directory {
  readonly kinds: readonly RuleKind[];
  /** An empty query returns suggestions. */
  search(words: string): Promise<readonly Known[]>;
  /** How they are known now; undefined when the messenger does not show them to the bot. */
  lookUp(subject: Subject): Promise<Known | undefined>;
  /** Prepare the messenger's own window for the owner to choose in; resolves with what opens it. */
  askOwner?(kind: RuleKind): Promise<string>;
}

const metLimit = 500;
/** How long somebody who was noted is not noted again. */
const notedForMs = 24 * 60 * 60_000;

/** One messenger's owner, whom it lets in, and whom its bot met. */
export class Access {
  public readonly owner: string | undefined;
  /** Whom the configuration lets in, whatever the rules are. */
  public readonly fixed: readonly Subject[];
  readonly #messenger: string;
  readonly #settings: WirebotSettingsStore;
  readonly #database: Database;

  public constructor(
    messenger: string,
    { owner, letIn }: ConfiguredAccess,
    settings: WirebotSettingsStore,
    database: Database,
  ) {
    this.owner = owner;
    this.fixed = letIn;
    this.#messenger = messenger;
    this.#settings = settings;
    this.#database = database;
  }

  public isOwner(personId: string): boolean {
    return this.owner === personId;
  }

  /** Whether someone may use the bot: a person by themselves anywhere, or all who are in one of `places`. */
  public letsIn(personId: string, places: readonly Subject[] = []): boolean {
    return (
      this.isOwner(personId) ||
      [{ kind: "person" as const, id: personId }, ...places].some(({ kind, id }) =>
        this.has(kind, id),
      )
    );
  }

  public rules(): readonly AccessRule[] {
    return this.#settings.read().access[this.#messenger] ?? [];
  }

  public letIn({ kind, id, name }: Known): void {
    if (this.has(kind, id)) return;
    this.change((rules) => [...rules, { kind, id, name: name.slice(0, 200) || id }]);
  }

  public shutOut(subject: Subject): void {
    this.change((rules) => rules.filter((rule) => !isSame(rule, subject)));
  }

  /** Search passes one snapshot for the whole directory. Connectors always read the current rules. */
  public has(kind: RuleKind, id: string, rules = this.rules()): boolean {
    const matches = (rule: Subject) =>
      rule.kind === kind &&
      (rule.id === id || (kind === "workspace" && rule.id === wholeWorkspace));
    return this.fixed.some(matches) || rules.some(matches);
  }

  /** Those the bot met, the latest first. */
  public met(): readonly Known[] {
    return this.#database
      .all<{ kind: RuleKind; id: string; name: string; detail: string | null }>(
        "select kind, id, name, detail from met where messenger = $messenger order by at desc",
        { messenger: this.#messenger },
      )
      .map(({ detail, ...known }) => ({ ...known, detail: detail ?? undefined }));
  }

  /** The bot met them. At their every message that changes nothing, and so costs no write to the disk. */
  public note({ kind, id, name, detail }: Known): void {
    const messenger = this.#messenger;
    const now = Date.now();
    const isNews = this.#database.run(
      `insert into met values ($messenger, $kind, $id, $name, $detail, $at)
       on conflict do update set name = $name, detail = $detail, at = $at
       where name <> $name or detail is not $detail or at < $before`,
      {
        ...{ messenger, kind, id, name: name || id, detail: detail ?? null },
        at: new Date(now).toISOString(),
        before: new Date(now - notedForMs).toISOString(),
      },
    );
    if (!isNews) return;
    this.#database.run(
      `delete from met where messenger = $messenger and rowid not in
       (select rowid from met where messenger = $messenger order by at desc limit ${metLimit})`,
      { messenger },
    );
  }

  private change(next: (rules: readonly AccessRule[]) => readonly AccessRule[]): void {
    this.#settings.update((settings) => ({
      ...settings,
      access: {
        ...settings.access,
        [this.#messenger]: next(settings.access[this.#messenger] ?? []),
      },
    }));
  }
}

export function isSame(left: Subject, right: Subject): boolean {
  return left.kind === right.kind && left.id === right.id;
}

/** Those with `words` in what is known of them, the ones whose name begins so first. */
export function matching(known: readonly Known[], words: string): readonly Known[] {
  const plain = (text: string): string => text.replace(/^[@#]/u, "").toLowerCase();
  const sought = plain(words.trim());
  const startsSo = ({ name, detail = "" }: Known): boolean =>
    plain(name).startsWith(sought) || plain(detail).startsWith(sought);
  return known
    .filter(({ id, name, detail = "" }) =>
      `${id}\n${name}\n${detail}`.toLowerCase().includes(sought),
    )
    .toSorted((left, right) => Number(startsSo(right)) - Number(startsSo(left)));
}
