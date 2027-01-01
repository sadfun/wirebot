/**
 * Who may use Wirebot. Each messenger has one owner, whom the configuration
 * names: the bot answers them, and they alone reach the settings and this list.
 * Anyone else is let in by a rule of the owner's: a person, wherever they write
 * to the bot, or a place, for everyone who writes there.
 */
import type { Database } from "../storage/database.js";
import type { ProviderReference } from "./channel.js";
import type { AccessRule, WirebotSettingsStore } from "./settings-store.js";

export const ruleKinds = ["person", "chat", "channel", "server", "workspace"] as const;
export type RuleKind = (typeof ruleKinds)[number];

/** The workspace the bot is in, for a configuration that does not know its id. */
export const wholeWorkspace = "*";

/** Someone or someplace, by the messenger's own id. */
export interface Subject {
  readonly kind: RuleKind;
  readonly id: string;
}

/** Someone or someplace as people know them. */
export interface Known extends Subject {
  readonly name: string;
  /** What tells them from another of the same name, such as `@anna` or a channel's server. */
  readonly detail?: string | undefined;
  /** An https address, or the picture itself as a data one. */
  readonly picture?: string | undefined;
}

/** What the configuration says of a messenger's people. */
export interface ConfiguredAccess {
  /** Undefined where a configuration from before 0.7 let a whole workspace in and named nobody. */
  readonly owner: string | undefined;
  /** Whom it lets in besides, whatever the owner's rules are. */
  readonly letIn: readonly Subject[];
}

/** A messenger's people and places, for the owner to choose from. */
export interface Directory {
  /** What a rule may be for there. */
  readonly kinds: readonly RuleKind[];
  /** Those with `words` in a name or an id; with no words, those worth showing before anything is typed. */
  search(words: string): Promise<readonly Known[]>;
  /** How they are known now; undefined when the messenger does not show them to the bot. */
  lookUp(subject: Subject): Promise<Known | undefined>;
}

/** One messenger's rules, as its connector asks about them. */
export interface Admission {
  readonly owner: string | undefined;
  has(kind: RuleKind, id: string): boolean;
  /** Note who wrote to the bot, or where it is: a messenger that lists nobody offers the owner these. */
  met(known: Known): void;
}

/** How many of a messenger's are kept of those met, the latest. */
const metLimit = 500;

export class Access {
  readonly #database: Database;
  readonly #settings: WirebotSettingsStore;
  readonly #configured: ReadonlyMap<string, ConfiguredAccess>;
  /** Who was noted since the start, so that it is not done at their every message. */
  readonly #noted = new Set<string>();

  public constructor(
    database: Database,
    settings: WirebotSettingsStore,
    configured: ReadonlyMap<string, ConfiguredAccess>,
  ) {
    this.#database = database;
    this.#settings = settings;
    this.#configured = configured;
  }

  public ownerOf(messenger: string): string | undefined {
    return this.#configured.get(messenger)?.owner;
  }

  public isOwner({ provider, resource, id }: ProviderReference): boolean {
    return resource === "user" && this.ownerOf(provider) === id;
  }

  /** Whom the configuration lets in, which only it can change. */
  public configured(messenger: string): readonly Subject[] {
    return this.#configured.get(messenger)?.letIn ?? [];
  }

  /** The owner's own rules. */
  public rules(messenger: string): readonly AccessRule[] {
    return this.#settings.read().access[messenger] ?? [];
  }

  public letIn(messenger: string, { kind, id, name }: Known): void {
    this.change(messenger, (rules) => [...rules, { kind, id, name: name.slice(0, 200) || id }]);
  }

  /** Whoever a rule let in is refused from their next message on. */
  public shutOut(messenger: string, subject: Subject): void {
    this.change(messenger, (rules) => rules.filter((rule) => !isSame(rule, subject)));
  }

  public isLetIn(messenger: string, subject: Subject): boolean {
    return [...this.configured(messenger), ...this.rules(messenger)].some(
      (rule) =>
        isSame(rule, subject) || (subject.kind === "workspace" && rule.id === wholeWorkspace),
    );
  }

  /** Those the bot met, the latest first. */
  public met(messenger: string): readonly Known[] {
    return this.#database
      .all<{ kind: RuleKind; id: string; name: string; detail: string | null }>(
        "select kind, id, name, detail from met where messenger = $messenger order by at desc",
        { messenger },
      )
      .map(({ detail, ...known }) => ({ ...known, detail: detail ?? undefined }));
  }

  public for(messenger: string): Admission {
    return {
      owner: this.ownerOf(messenger),
      has: (kind, id) => this.isLetIn(messenger, { kind, id }),
      met: (known) => this.note(messenger, known),
    };
  }

  private change(
    messenger: string,
    next: (rules: readonly AccessRule[]) => readonly AccessRule[],
  ): void {
    this.#settings.update((settings) => {
      const rules = next(settings.access[messenger] ?? []).filter(
        (rule, index, all) => all.findIndex((other) => isSame(rule, other)) === index,
      );
      return { ...settings, access: { ...settings.access, [messenger]: rules } };
    });
  }

  private note(messenger: string, { kind, id, name, detail }: Known): void {
    const key = [messenger, kind, id, name].join(" ");
    if (this.#noted.has(key)) return;
    // By then some may be off the list again.
    if (this.#noted.size >= metLimit) this.#noted.clear();
    this.#database.run(
      "insert or replace into met values ($messenger, $kind, $id, $name, $detail, $at)",
      {
        messenger,
        kind,
        id,
        name: name || id,
        detail: detail ?? null,
        at: new Date().toISOString(),
      },
    );
    this.#database.run(
      `delete from met where messenger = $messenger and rowid not in
       (select rowid from met where messenger = $messenger order by at desc limit ${metLimit})`,
      { messenger },
    );
    this.#noted.add(key);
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
