/**
 * Who may use Wirebot. Each messenger has one owner, whom Wirebot's
 * configuration names and nothing here can change: the bot answers them
 * alone, and only they reach what is common to all, as the settings and this
 * very list. Anyone else is let in by a rule of the owner's: a person,
 * wherever they write to the bot, or a place, for everyone who writes there.
 * Those let in share all the rest: chats' history, MCP servers, skills.
 *
 * What a messenger's ids mean is its connector's to know: this keeps the
 * rules, and a connector asks whether there is one.
 */
import type { Database } from "../storage/database.js";
import type { ProviderReference } from "./channel.js";
import type { WirebotSettingsStore } from "./settings-store.js";

/** Whom a rule may let in: a person, or everyone in a place of this kind. */
export const ruleKinds = ["person", "chat", "channel", "server", "workspace"] as const;
export type RuleKind = (typeof ruleKinds)[number];

/** The workspace the bot is in, for a configuration that lets all of it in and does not know its id. */
export const ownWorkspace = "*";

/** Someone or someplace, by the messenger's own id. */
export interface Subject {
  readonly kind: RuleKind;
  readonly id: string;
}

/** Someone or someplace as people know them. */
export interface Known extends Subject {
  readonly name: string;
  /** What tells them from another of the same name, such as `@anna` or a channel's server. */
  readonly detail?: string;
  /** Their picture, for a page to show: an https address, or the picture itself as a data one. */
  readonly picture?: string;
}

/** A rule, with the name its subject had when it was made. */
export interface AccessRule extends Subject {
  readonly name: string;
}

/** A messenger's part of Wirebot's configuration. */
export interface ConfiguredAccess {
  /** Undefined where an older configuration let everyone in and named nobody: nobody reaches the settings then. */
  readonly owner: string | undefined;
  /** Whom else the configuration lets in, whatever the owner's rules are. */
  readonly letIn: readonly Subject[];
}

/** What a messenger tells of its people and places, for the owner to choose from. */
export interface Directory {
  /** What a rule may be for there, in the order the owner is shown them. */
  readonly kinds: readonly RuleKind[];
  /**
   * Those with `words` in a name, a handle or an id, the likeliest first; with
   * no words, those worth showing before anything is typed.
   */
  search(words: string): Promise<readonly Known[]>;
  /** How they are known now; undefined for whom the messenger does not know, or the bot cannot see. */
  lookUp(subject: Subject): Promise<Known | undefined>;
  /**
   * Have the messenger's own app ask the owner whom to let in, where it can.
   * Resolves with what the app needs to ask; the connector makes the rules of
   * what they pick.
   */
  ask?(kind: RuleKind): Promise<string>;
}

/** One messenger's rules, as its connector asks about them. */
export interface Admission {
  readonly owner: string | undefined;
  /** Everyone who is let in by a rule, and every place. */
  readonly subjects: readonly Subject[];
  /** Whether a rule is for this person, or for everyone in this place. */
  has(kind: RuleKind, id: string): boolean;
  /** Let in whom the owner picked in the messenger itself. */
  letIn(rules: readonly AccessRule[]): void;
  /**
   * Note someone who wrote to the bot and is not let in, or a place the bot is
   * in: where a messenger lists nobody, the owner finds them by this alone.
   */
  met(known: Known): void;
  /** The bot is in a place no more: it is not offered again. */
  left(place: Subject): void;
  /** The messenger gave a place another id. */
  moved(place: Subject, id: string): void;
}

const nameLimit = 200;
/** How many a messenger's newcomers are kept, the latest met. */
const metLimit = 500;
/** Someone who writes again and again is noted again only after this. */
const notedForMs = 60 * 60_000;

export class Access {
  readonly #database: Database;
  readonly #settings: WirebotSettingsStore;
  readonly #configured: ReadonlyMap<string, ConfiguredAccess>;
  /** When each was last noted, and as what. */
  readonly #noted = new Map<string, Readonly<{ at: number; as: string }>>();

  public constructor(
    database: Database,
    settings: WirebotSettingsStore,
    configured: ReadonlyMap<string, ConfiguredAccess>,
  ) {
    this.#database = database;
    this.#settings = settings;
    this.#configured = configured;
  }

  /** Whether a person is the owner: the one test for all that is the owner's alone. */
  public isOwner({ provider, resource, id }: ProviderReference): boolean {
    return resource === "user" && this.ownerOf(provider) === id;
  }

  public ownerOf(messenger: string): string | undefined {
    return this.#configured.get(messenger)?.owner;
  }

  /** Whom the configuration lets in, which only it can change. */
  public configured(messenger: string): readonly Subject[] {
    const { owner, letIn = [] } = this.#configured.get(messenger) ?? {};
    return letIn.filter(({ kind, id }) => kind !== "person" || id !== owner);
  }

  /** The owner's own rules, in the order they were made. */
  public rules(messenger: string): readonly AccessRule[] {
    return this.#settings.read().access[messenger] ?? [];
  }

  /** Let more in. Whoever is let in already stays as they are. */
  public letIn(messenger: string, rules: readonly AccessRule[]): void {
    const configured = this.configured(messenger);
    const added = rules
      .filter(({ kind, id }) => kind !== "person" || id !== this.ownerOf(messenger))
      .filter((rule) => !configured.some((subject) => isSame(subject, rule)))
      .map(({ kind, id, name }) => ({ kind, id, name: shown(name) || id }));
    this.change(messenger, (current) => [...current, ...added]);
  }

  /** Take a rule back; whoever it let in is refused from their next message on. */
  public shutOut(messenger: string, subject: Subject): void {
    this.change(messenger, (current) => current.filter((rule) => !isSame(rule, subject)));
  }

  /** Those met who are not let in yet, with `words` in what is known of them, the latest first. */
  public newcomers(messenger: string, words: string): readonly Known[] {
    const sought = words.toUpperCase();
    const letIn = [...this.configured(messenger), ...this.rules(messenger)];
    return this.#database
      .all<{ kind: RuleKind; id: string; name: string; detail: string | null }>(
        "select kind, id, name, detail from met where messenger = $messenger order by at desc",
        { messenger },
      )
      .filter(({ id, name, detail }) =>
        [id, name, detail ?? ""].some((text) => text.toUpperCase().includes(sought)),
      )
      .filter((known) => !letIn.some((subject) => isSame(subject, known)))
      .map(({ kind, id, name, detail }) => ({
        kind,
        id,
        name,
        ...(detail === null ? {} : { detail }),
      }));
  }

  /** A messenger's rules, for its connector. */
  public for(messenger: string): Admission {
    const subjects = (): readonly Subject[] => [
      ...this.configured(messenger),
      ...this.rules(messenger),
    ];
    return {
      owner: this.ownerOf(messenger),
      get subjects() {
        return subjects();
      },
      has: (kind, id) => subjects().some((subject) => isSame(subject, { kind, id })),
      letIn: (rules) => this.letIn(messenger, rules),
      met: (known) => this.note(messenger, known),
      left: (place) => this.forget(messenger, place),
      moved: (place, id) => {
        this.forget(messenger, place);
        this.change(messenger, (current) =>
          current.map((rule) => (isSame(rule, place) ? { ...rule, id } : rule)),
        );
      },
    };
  }

  /** Change the owner's rules; of two that come to be for the same, the first stays. */
  private change(
    messenger: string,
    next: (rules: readonly AccessRule[]) => readonly AccessRule[],
  ): void {
    this.#settings.update((current) => {
      const rules = next(current.access[messenger] ?? []).filter(
        (rule, index, all) => all.findIndex((other) => isSame(rule, other)) === index,
      );
      return { ...current, access: { ...current.access, [messenger]: rules } };
    });
  }

  private note(messenger: string, { kind, id, name, detail }: Known): void {
    if (kind === "person" && id === this.ownerOf(messenger)) return;
    const key = `${messenger} ${kind} ${id}`;
    const as = `${name} ${detail}`;
    const before = this.#noted.get(key);
    if (before?.as === as && Date.now() - before.at < notedForMs) return;
    if (this.#noted.size >= metLimit) this.#noted.clear();
    this.#noted.set(key, { at: Date.now(), as });
    this.#database.run(
      "insert or replace into met values ($messenger, $kind, $id, $name, $detail, $at)",
      {
        messenger,
        kind,
        id,
        name: shown(name) || id,
        detail: detail === undefined ? null : shown(detail),
        at: new Date().toISOString(),
      },
    );
    this.#database.run(
      `delete from met where messenger = $messenger and rowid not in
       (select rowid from met where messenger = $messenger order by at desc limit ${metLimit})`,
      { messenger },
    );
  }

  private forget(messenger: string, { kind, id }: Subject): void {
    this.#noted.delete(`${messenger} ${kind} ${id}`);
    this.#database.run(
      "delete from met where messenger = $messenger and kind = $kind and id = $id",
      { messenger, kind, id },
    );
  }
}

export function isSame(left: Subject, right: Subject): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "workspace" && [left.id, right.id].includes(ownWorkspace)) return true;
  return left.id === right.id;
}

/** A name on one line and no longer than it may be, without what would turn the text around it. */
function shown(name: string): string {
  return name
    .replaceAll(/[\u202a-\u202e\u2066-\u2069]/gu, "")
    .replaceAll(/[\s\p{Cc}]+/gu, " ")
    .trim()
    .slice(0, nameLimit);
}
