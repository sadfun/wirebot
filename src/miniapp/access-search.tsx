/**
 * The field that finds whom to let in: a messenger's people and places come up
 * below it as one types, the likely ones before anything is typed, by kind and
 * with what letting each in means.
 */
import { Building2, Hash, type LucideIcon, MessagesSquare, Server } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type { Known, RuleKind } from "../core/access.js";
import type { MessengerAccess } from "./access.js";
import {
  effectOf,
  groupNames,
  initials,
  isWide,
  messengerName,
  nameOf,
  nothingFound,
} from "./access-words.js";
import { requestAccessSearch } from "./api.js";
import { cn } from "./cn.js";
import { useDesktop } from "./layout.js";
import { messageOf } from "./shared.js";
import { Badge, IconTile, SearchField, Spinner, toneOf } from "./ui.js";

/** How long the typing has to rest before the messenger is asked. */
const restMs = 200;

interface Answer {
  /** What was asked for; the field may say something else by now. */
  readonly query: string;
  readonly groups: readonly (readonly [RuleKind, readonly Known[]])[];
  readonly error?: string;
}

interface AccessSearchProps {
  readonly messenger: MessengerAccess;
  readonly busy: boolean;
  readonly onPick: (known: Known) => void;
}

export function AccessSearch({ messenger, busy, onPick }: AccessSearchProps): ReactElement {
  const { id, kinds } = messenger;
  const desktop = useDesktop();
  const field = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [words, setWords] = useState("");
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState<Answer>();
  const [active, setActive] = useState<number>();
  const query = words.trim();
  const isCurrent = answer?.query === query;
  const found = answer?.groups.flatMap(([, known]) => known) ?? [];

  useEffect(() => {
    if (!open) return;
    let current = true;
    const show = (next: Answer): void => {
      if (!current) return;
      setAnswer(next);
      // Enter takes the likeliest of those asked for, and nobody of those nobody asked for.
      setActive(query === "" || next.groups.length === 0 ? undefined : 0);
    };
    const timer = window.setTimeout(
      () => {
        requestAccessSearch(id, query).then(
          (known) => show({ query, groups: byKind(known) }),
          (error: unknown) => show({ query, groups: [], error: messageOf(error) }),
        );
      },
      query === "" ? 0 : restMs,
    );
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [id, open, query]);

  const close = (): void => {
    setOpen(false);
    // Whoever is let in meanwhile is not to come up again.
    setAnswer(undefined);
    setActive(undefined);
  };
  const pick = (known: Known): void => {
    if (busy) return;
    setWords("");
    close();
    onPick(known);
  };
  const move = (step: 1 | -1): void => {
    if (found.length === 0) return;
    const from = active ?? (step === 1 ? -1 : 0);
    const next = (from + step + found.length) % found.length;
    setActive(next);
    document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: "nearest" });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    // A key that only ends the writing of a character is none of these.
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) setOpen(true);
      else if (isCurrent) move(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const chosen = isCurrent && active !== undefined ? found[active] : undefined;
      if (open && chosen !== undefined) pick(chosen);
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (open) close();
      else setWords("");
    }
  };

  const suggestion = (known: Known, index: number): ReactElement => (
    <button
      key={`${known.kind} ${known.id}`}
      id={`${listId}-${index}`}
      type="button"
      role="option"
      tabIndex={-1}
      aria-selected={index === active}
      className={cn("suggestion", index === active && "suggestion-active")}
      // The field keeps the focus, and with it the keyboard of a phone.
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={() => setActive(index)}
      onClick={() => pick(known)}
    >
      <Face known={known} />
      <span className="suggestion-copy">
        <span className="suggestion-name">{nameOf(known)}</span>
        {known.detail === undefined ? undefined : (
          <span className="suggestion-detail">{known.detail}</span>
        )}
      </span>
      {isWide(known.kind) ? <Badge tone="warning">Everyone</Badge> : undefined}
    </button>
  );
  let status: ReactNode;
  if (answer?.error !== undefined) status = <span className="text-danger">{answer.error}</span>;
  else if (found.length > 0) status = undefined;
  else status = isCurrent ? nothingFound(id, query) : "Searching…";

  const waiting = busy || (open && !isCurrent);
  let index = 0;
  return (
    <div ref={field} className={cn("finder", waiting && "finder-busy")}>
      <SearchField
        placeholder={`Add a ${anyOf(kinds)}`}
        aria-label={`Let someone in to ${messengerName(id)}`}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        role="combobox"
        aria-autocomplete="list"
        aria-controls={listId}
        aria-expanded={open && found.length > 0}
        aria-activedescendant={
          open && isCurrent && active !== undefined ? `${listId}-${active}` : undefined
        }
        value={words}
        onChange={(event) => {
          setWords(event.currentTarget.value);
          setActive(undefined);
          setOpen(true);
        }}
        onFocus={() => {
          setOpen(true);
          // A phone's keyboard takes half of the screen: what is found needs the rest.
          if (!desktop) field.current?.scrollIntoView({ block: "start", behavior: "smooth" });
        }}
        onClick={() => setOpen(true)}
        onBlur={close}
        onKeyDown={onKeyDown}
      />
      {waiting ? <Spinner className="finder-spinner" /> : undefined}
      {!open ? undefined : (
        <div className="finder-popup">
          <div
            id={listId}
            role="listbox"
            aria-label={`Found in ${messengerName(id)}`}
            className={cn("suggestions", !isCurrent && "suggestions-old")}
          >
            {answer?.groups.map(([kind, known]) => (
              <fieldset key={kind}>
                <legend className="suggestions-kind">
                  <strong>{groupNames[kind]}</strong>{" "}
                  <span className={isWide(kind) ? "text-warning" : undefined}>
                    {effectOf(kind, id)}
                  </span>
                </legend>
                {known.map((one) => suggestion(one, index++))}
              </fieldset>
            ))}
          </div>
          <div role="status" className={status === undefined ? undefined : "finder-status"}>
            {status}
          </div>
        </div>
      )}
    </div>
  );
}

/** Kind by kind, the kind of the likeliest first. */
function byKind(known: readonly Known[]): Answer["groups"] {
  return [...new Set(known.map(({ kind }) => kind))].map((kind) => [
    kind,
    known.filter((one) => one.kind === kind),
  ]);
}

/** “person, channel, or workspace” */
function anyOf(kinds: readonly RuleKind[]): string {
  return new Intl.ListFormat("en", { type: "disjunction" }).format(kinds);
}

const placeIcons: Readonly<Record<Exclude<RuleKind, "person">, LucideIcon>> = {
  chat: MessagesSquare,
  channel: Hash,
  server: Server,
  workspace: Building2,
};

/** Someone's picture; without one, a person's initials, or the mark of what a place is. */
export function Face({ known }: { readonly known: Known }): ReactElement {
  const { kind, id, name, picture } = known;
  const [lost, setLost] = useState<string>();
  if (picture !== undefined && picture !== lost) {
    return (
      <img
        className={cn("avatar", kind === "person" && "avatar-person")}
        src={picture}
        alt=""
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setLost(picture)}
      />
    );
  }
  if (kind !== "person") {
    return (
      <IconTile icon={placeIcons[kind]} tone={isWide(kind) ? "amber" : "gray"} className="avatar" />
    );
  }
  return (
    <span className={cn("avatar avatar-person", `tone-${toneOf(id)}`)} aria-hidden="true">
      {initials(name)}
    </span>
  );
}
