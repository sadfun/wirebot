/** The Access page: each messenger's owner, whom they let in, and a field to let in more. */
import { Building2, Hash, MessagesSquare, Server, UserPlus, X } from "lucide-react";
import { type KeyboardEvent, type ReactElement, useEffect, useRef, useState } from "react";
import { isSame, type Known, type RuleKind } from "../core/access.js";
import { sleep } from "../shared/async.js";
import { capitalize } from "../shared/text.js";
import type { AccessView, MessengerAccess } from "./access.js";
import { call } from "./api.js";
import { ConfirmDialog } from "./dialogs.js";
import { useDesktop } from "./layout.js";
import { messageOf, useAsync } from "./shared.js";
import { askInTelegram, canAskInTelegram, notifyHaptic } from "./telegram.js";
import {
  Avatar,
  Badge,
  Button,
  Group,
  Hint,
  IconTile,
  LoadingState,
  Notice,
  Row,
  RowButton,
  SearchField,
  SectionLabel,
  Spinner,
} from "./ui.js";

/** What each kind is called, and whom letting one in lets in. */
const kindWords: Readonly<Record<RuleKind, { readonly name: string; readonly effect: string }>> = {
  person: { name: "people", effect: "Wherever they write to the bot" },
  chat: { name: "groups", effect: "Everyone in the group" },
  channel: { name: "channels", effect: "Everyone in the channel, guests too" },
  server: { name: "servers", effect: "Everyone on the server, in all its channels" },
  workspace: { name: "the workspace", effect: "Every full member, in channels and direct chats" },
};
/** Whom a call lets in or shuts out; their picture stays here. */
const ruleOf = (messenger: string, { kind, id, name }: Known) => ({ messenger, kind, id, name });
const isWide = ({ kind }: Known): boolean => kind === "server" || kind === "workspace";
const searchHints: Readonly<Record<string, string>> = {
  telegram: "Search people and groups the bot has seen, or enter a user ID.",
  discord: "Enter the start of a name on a shared server, or a user ID.",
};

type Change = (make: () => Promise<AccessView>) => Promise<void>;

export function AccessPage(): ReactElement {
  const [view, setView] = useState<AccessView>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const change: Change = async (make) => {
    setBusy(true);
    setError(undefined);
    try {
      setView(await make());
    } catch (reason) {
      setError(messageOf(reason));
      notifyHaptic("error");
    } finally {
      setBusy(false);
    }
  };
  // Once, when the page opens.
  useEffect(() => void change(() => call("access")), []);
  if (view === undefined) {
    return (
      <LoadingState
        header={error === undefined ? "Loading who is let in" : "Couldn’t load who is let in"}
        error={error}
        onRetry={() => void change(() => call("access"))}
      />
    );
  }
  return (
    <>
      {error === undefined ? undefined : <Notice tone="error">{error}</Notice>}
      {view.isolated ? undefined : (
        <Notice tone="warning">
          Outside the Docker image nothing keeps the agents from Wirebot’s own files. Let in only
          people you trust with this list and this machine.
        </Notice>
      )}
      {view.messengers.map((access) => (
        <MessengerSection key={access.messenger} access={access} busy={busy} change={change} />
      ))}
      <Hint>
        Everyone let in shares the chats’ history, MCP servers, skills and files with you. Only you
        reach these settings.
      </Hint>
    </>
  );
}

interface MessengerSectionProps {
  readonly access: MessengerAccess;
  readonly busy: boolean;
  readonly change: Change;
}

function MessengerSection({ access, busy, change }: MessengerSectionProps): ReactElement {
  const { messenger, owner, kinds, rules } = access;
  /** Taken off the list here; they stay in sight, to be put back, until the page is left. */
  const [taken, setTaken] = useState<readonly Known[]>([]);
  const out = taken.filter((known) => !rules.some((rule) => isSame(rule, known)));
  const shown = [...rules, ...out.map((known) => ({ ...known, fixed: false }))].sort(
    (left, right) =>
      kinds.indexOf(left.kind) - kinds.indexOf(right.kind) || left.name.localeCompare(right.name),
  );
  const takeOut = (rule: Known): void => {
    setTaken([...out, rule]);
    void change(() => call("shutOut", ruleOf(messenger, rule)));
  };
  return (
    <section className="section">
      <SectionLabel>{capitalize(messenger)}</SectionLabel>
      <Finder access={access} busy={busy} change={change} />
      {canAskInTelegram && messenger === "telegram" ? (
        <TelegramWindow access={access} busy={busy} change={change} />
      ) : undefined}
      <Group>
        {owner === undefined ? (
          <Row
            label="No owner"
            detail={`Set ${messenger.toUpperCase()}_OWNER_ID to open these settings from here.`}
          />
        ) : (
          <Row
            before={<Face known={owner} />}
            label={owner.name}
            detail={owner.detail}
            after={<Badge tone="accent">Owner</Badge>}
          />
        )}
        {shown.map(({ fixed, ...rule }) => {
          const isOut = out.some((known) => isSame(rule, known));
          const effect = rule.kind === "person" ? undefined : kindWords[rule.kind].effect;
          const facts = [rule.detail, effect].filter(Boolean).join(" · ") || undefined;
          return (
            <Row
              key={`${rule.kind} ${rule.id}`}
              tone={isOut ? "muted" : undefined}
              before={<Face known={rule} />}
              label={rule.name}
              detail={isOut ? "Taken off the list" : facts}
              after={
                fixed ? (
                  <Badge>Set in .env</Badge>
                ) : isOut ? (
                  <Button
                    variant="secondary"
                    size="s"
                    aria-label={`Let ${rule.name} in again`}
                    disabled={busy}
                    onClick={() => void change(() => call("letIn", ruleOf(messenger, rule)))}
                  >
                    Undo
                  </Button>
                ) : (
                  <Button
                    variant="plain"
                    size="s"
                    aria-label={`Remove ${rule.name}`}
                    disabled={busy}
                    onClick={() => takeOut(rule)}
                  >
                    <X aria-hidden="true" />
                  </Button>
                )
              }
            />
          );
        })}
      </Group>
    </section>
  );
}

/** The field that finds whom to let in: they come up below it, by kind, the likely ones before any typing. */
function Finder({ access, busy, change }: MessengerSectionProps): ReactElement {
  const { messenger, kinds, rules } = access;
  const desktop = useDesktop();
  const finder = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [words, setWords] = useState("");
  const [query, setQuery] = useState("");
  const [wide, setWide] = useState<Known>();
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(words), words === "" ? 0 : 250);
    return () => window.clearTimeout(timer);
  }, [words]);
  useEffect(() => {
    // A phone's keyboard takes half of the screen: what is found needs the rest.
    if (open && !desktop) finder.current?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [open, desktop]);
  // Only show results for the current text and list, including while a new search is pending.
  const { value, error } = useAsync(
    open
      ? async () => ({ query, rules, rows: await call("findToLetIn", { messenger, words: query }) })
      : undefined,
    [open, messenger, query, rules],
  );
  const found = value?.query === words && value.rules === rules ? value.rows : undefined;
  const letIn = async (known: Known): Promise<void> => {
    await change(() => call("letIn", ruleOf(messenger, known)));
    setWide(undefined);
  };
  const pick = (known: Known): void => {
    setOpen(false);
    setWords("");
    if (isWide(known)) setWide(known);
    else void letIn(known);
  };
  /** Arrows go through the field and what it found; Enter in the field takes the likeliest. */
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const stops = [...event.currentTarget.querySelectorAll<HTMLElement>("input, button")];
    const at = stops.indexOf(event.target as HTMLElement);
    if (event.key === "Escape") setOpen(false);
    else if (event.key === "ArrowDown") stops[at + 1]?.focus();
    else if (event.key === "ArrowUp") stops[at - 1]?.focus();
    else if (event.key !== "Enter" || at !== 0 || event.nativeEvent.isComposing) return;
    else if (words !== "") stops[1]?.click();
    event.preventDefault();
  };
  const sought = new Intl.ListFormat("en", { type: "disjunction" }).format(
    kinds.map((kind) => kindWords[kind].name),
  );
  return (
    <>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: its field and buttons take the keys. */}
      <div
        ref={finder}
        className="finder"
        onKeyDown={onKeyDown}
        onBlur={({ currentTarget, relatedTarget }) => {
          if (!currentTarget.contains(relatedTarget)) setOpen(false);
        }}
      >
        <SearchField
          aria-label={`Let in ${sought} from ${capitalize(messenger)}`}
          placeholder={`Let in ${sought}`}
          value={words}
          onClick={() => setOpen(true)}
          onFocus={() => setOpen(true)}
          onChange={(event) => {
            setWords(event.target.value);
            setOpen(true);
          }}
        />
        {open ? (
          // The field keeps the focus, and with it the keyboard of a phone.
          // biome-ignore lint/a11y/noStaticElementInteractions: only its buttons are pressed.
          <div className="finder-popup" onMouseDown={(event) => event.preventDefault()}>
            {found === undefined || found.length === 0 ? (
              <div className="finder-status" role="status">
                {error !== undefined && words === query ? (
                  <span className="text-danger">{error}</span>
                ) : found === undefined ? (
                  <Spinner />
                ) : (
                  `Nobody else is found. ${searchHints[messenger] ?? ""}`
                )}
              </div>
            ) : (
              // The likeliest comes first, with its kind: Enter takes it.
              [...new Set(found.map(({ kind }) => kind))].map((kind) => (
                <fieldset key={kind}>
                  <legend className="finder-kind">
                    <strong>{capitalize(kindWords[kind].name)}</strong> {kindWords[kind].effect}
                  </legend>
                  {found
                    .filter((known) => known.kind === kind)
                    .map((known) => (
                      <RowButton
                        key={known.id}
                        before={<Face known={known} />}
                        label={known.name}
                        detail={known.detail}
                        after={
                          isWide(known) ? (
                            <Badge tone="warning">Everyone</Badge>
                          ) : (
                            <UserPlus className="row-chevron" aria-hidden="true" />
                          )
                        }
                        disabled={busy}
                        onClick={() => pick(known)}
                      />
                    ))}
                </fieldset>
              ))
            )}
          </div>
        ) : undefined}
      </div>
      {wide === undefined ? undefined : (
        <ConfirmDialog
          title={`Let in everyone in ${wide.name}?`}
          description="All of them will be able to give work to your agents, now and when they join later."
          error={undefined}
          busy={busy}
          confirmLabel="Let everyone in"
          variant="primary"
          onCancel={() => setWide(undefined)}
          onConfirm={() => void letIn(wide)}
        />
      )}
    </>
  );
}

/** Telegram tells the bot, and not this page, whom the owner chose: how many times to look, a second apart. */
const looksForChosen = 8;

/** Telegram's own window with the owner's people and groups, which no bot can search. */
function TelegramWindow({ access, busy, change }: MessengerSectionProps): ReactElement {
  const { messenger, rules } = access;
  const look = async (): Promise<AccessView> => {
    for (let looks = 1; looks <= looksForChosen; looks += 1) {
      await sleep(1_000);
      const view = await call("access");
      const now = view.messengers.find((other) => other.messenger === messenger)?.rules ?? [];
      if (now.some((rule) => !rules.some((known) => isSame(rule, known)))) return view;
    }
    throw new Error(
      "Nobody new is on the list yet. Whom you chose may be let in already, or Telegram is slow: open this page again in a minute.",
    );
  };
  const choose = (kind: RuleKind): void => {
    void change(async () => {
      askInTelegram(await call("askToLetIn", { messenger, kind }), () => void change(look));
      return await call("access");
    });
  };
  return (
    <div className="finder-window">
      <Button variant="secondary" size="s" disabled={busy} onClick={() => choose("person")}>
        <UserPlus aria-hidden="true" />
        Choose people…
      </Button>
      <Button variant="secondary" size="s" disabled={busy} onClick={() => choose("chat")}>
        <MessagesSquare aria-hidden="true" />
        Choose a group…
      </Button>
    </div>
  );
}

const placeIcons = { chat: MessagesSquare, channel: Hash, server: Server, workspace: Building2 };

/** Someone's picture; without one a person's letters, or the sign of what a place is. */
function Face({ known: { kind, id, name, picture } }: { readonly known: Known }): ReactElement {
  const [lost, setLost] = useState<string>();
  if (picture !== undefined && picture !== lost) {
    const shape = kind === "person" ? "avatar avatar-person" : "avatar";
    return <img className={shape} src={picture} alt="" onError={() => setLost(picture)} />;
  }
  if (kind === "person") return <Avatar id={id} name={name} className="avatar-person" />;
  return <IconTile icon={placeIcons[kind]} tone="gray" className="avatar" />;
}
