/** Each messenger has one owner. A rule grants access to a person anywhere or to everyone in a place. */
import type { Database } from "../storage/database.js";
import type { ProviderReference } from "./channel.js";
import type { AccessRule, WirebotSettingsStore } from "./settings-store.js";

export const ruleKinds = ["person", "chat", "channel", "server", "workspace"] as const;
export type RuleKind = (typeof ruleKinds)[number];

/** The workspace the bot is in, for a configuration that does not know its id. */
export const wholeWorkspace = "*";

export interface Subject {
  readonly kind: RuleKind;
  readonly id: string;
}

/** Places this sender can count towards a rule, as identified by the messenger. */
export type Places = readonly { readonly kind: Exclude<RuleKind, "person">; readonly id: string }[];
export type Role = "owner" | "member";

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
}

/** One messenger's rules, as its connector asks about them. */
export interface Admission {
  readonly owner: string | undefined;
  role(userId: string, places?: Places): Role | undefined;
  met(known: Known): void;
}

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

  /** Decide from one current snapshot, including after any messenger lookups. */
  public role(messenger: string, userId: string, places: Places = []): Role | undefined {
    if (!userId) return undefined;
    if (this.ownerOf(messenger) === userId) return "owner";
    const rules = this.rules(messenger);
    const allowed = (subject: Subject) => this.has(messenger, subject, rules);
    if (allowed({ kind: "person", id: userId }) || places.some(allowed)) return "member";
    return undefined;
  }

  public configured(messenger: string): readonly Subject[] {
    return this.#configured.get(messenger)?.letIn ?? [];
  }

  public rules(messenger: string): readonly AccessRule[] {
    return this.#settings.read().access[messenger] ?? [];
  }

  public letIn(messenger: string, known: Known): void {
    const { kind, id, name } = known;
    if (this.has(messenger, known)) return;
    this.change(messenger, (rules) => [...rules, { kind, id, name: name.slice(0, 200) || id }]);
  }

  public shutOut(messenger: string, subject: Subject): void {
    this.change(messenger, (rules) => rules.filter((rule) => !isSame(rule, subject)));
  }

  /** Search passes one snapshot for the whole directory. Connectors always read the current rules. */
  public has(messenger: string, subject: Subject, rules = this.rules(messenger)): boolean {
    const matches = (rule: Subject) =>
      isSame(rule, subject) ||
      (subject.kind === "workspace" && rule.kind === "workspace" && rule.id === wholeWorkspace);
    return this.configured(messenger).some(matches) || rules.some(matches);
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
      role: (userId, places) => this.role(messenger, userId, places),
      met: (known) => this.note(messenger, known),
    };
  }

  private change(
    messenger: string,
    next: (rules: readonly AccessRule[]) => readonly AccessRule[],
  ): void {
    this.#settings.update((settings) => {
      const rules = next(settings.access[messenger] ?? []);
      return { ...settings, access: { ...settings.access, [messenger]: rules } };
    });
  }

  private note(messenger: string, { kind, id, name, detail }: Known): void {
    const key = JSON.stringify([messenger, kind, id, name, detail]);
    if (this.#noted.has(key)) return;
    if (this.#noted.size >= metLimit) this.#noted.clear();
    const at = new Date().toISOString();
    this.#database.run(
      "insert or replace into met values ($messenger, $kind, $id, $name, $detail, $at)",
      { messenger, kind, id, name: name || id, detail: detail ?? null, at },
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
