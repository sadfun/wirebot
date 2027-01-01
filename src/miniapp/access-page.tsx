/** The Access page: each messenger's owner, whom they let in, and a search for whom to let in besides. */
import {
  Building2,
  Hash,
  type LucideIcon,
  MessagesSquare,
  Server,
  UserPlus,
  X,
} from "lucide-react";
import { type ReactElement, useEffect, useState } from "react";
import type { Known, RuleKind } from "../core/access.js";
import type { AccessView, MessengerAccess } from "./access.js";
import { requestAccess, requestAccessSearch, requestLetIn, requestShutOut } from "./api.js";
import { ConfirmDialog } from "./dialogs.js";
import { messageOf } from "./shared.js";
import { notifyHaptic } from "./telegram.js";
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

const names: Readonly<Record<string, string>> = {
  telegram: "Telegram",
  slack: "Slack",
  discord: "Discord",
};
const kindNames: Readonly<Record<RuleKind, string>> = {
  person: "people",
  chat: "groups",
  channel: "channels",
  server: "servers",
  workspace: "the workspace",
};
/** Where a search does not find everyone, whom it does. */
const searchHints: Readonly<Record<string, string>> = {
  telegram:
    "Telegram has no search for bots. Here are the people who wrote to yours and the groups it is in; anyone else is found by their numeric ID.",
  discord:
    "People are found by how their name begins, on the servers your bot is in, and anyone by their user ID.",
};

/** Makes a change and shows what came of it. */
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
  // biome-ignore lint/correctness/useExhaustiveDependencies: loaded once, when the page opens.
  useEffect(() => void change(requestAccess), []);
  if (view === undefined) {
    return (
      <LoadingState
        header={error === undefined ? "Loading who is let in" : "Couldn’t load who is let in"}
        error={error}
        onRetry={() => void change(requestAccess)}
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
  const { messenger, owner, rules } = access;
  const [adding, setAdding] = useState(false);
  return (
    <section className="section">
      <SectionLabel
        action={
          <Button variant="plain" size="s" onClick={() => setAdding(!adding)}>
            {adding ? undefined : <UserPlus aria-hidden="true" />}
            {adding ? "Done" : "Let in"}
          </Button>
        }
      >
        {names[messenger] ?? messenger}
      </SectionLabel>
      {adding ? <LetIn access={access} busy={busy} change={change} /> : undefined}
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
        {rules.map(({ fixed, ...rule }) => (
          <Row
            key={`${rule.kind} ${rule.id}`}
            before={<Face known={rule} />}
            label={rule.name}
            detail={rule.detail}
            after={
              fixed ? (
                <Badge>Set in .env</Badge>
              ) : (
                <Button
                  variant="plain"
                  size="s"
                  aria-label={`Remove ${rule.name}`}
                  disabled={busy}
                  onClick={() => void change(() => requestShutOut(messenger, rule))}
                >
                  <X aria-hidden="true" />
                </Button>
              )
            }
          />
        ))}
      </Group>
    </section>
  );
}

function LetIn({ access, busy, change }: MessengerSectionProps): ReactElement {
  const { messenger, kinds, rules } = access;
  const [words, setWords] = useState("");
  const [found, setFound] = useState<readonly Known[]>();
  /** What they were found by: once it is another word, a row is not to be pressed by mistake. */
  const [foundBy, setFoundBy] = useState("");
  const [error, setError] = useState<string>();
  /** So many people that it takes a second word. */
  const [wide, setWide] = useState<Known>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: whoever was let in is to go from the list.
  useEffect(() => {
    let isCurrent = true;
    const show = (known: readonly Known[] | undefined, failure?: string): void => {
      if (!isCurrent) return;
      setFound(known);
      setFoundBy(words);
      setError(failure);
    };
    const search = (): void => {
      requestAccessSearch(messenger, words).then(show, (reason) => show([], messageOf(reason)));
    };
    const timer = window.setTimeout(search, words === "" ? 0 : 250);
    return () => {
      isCurrent = false;
      window.clearTimeout(timer);
    };
  }, [messenger, words, rules]);
  const letIn = async (known: Known): Promise<void> => {
    await change(() => requestLetIn(messenger, known));
    setWide(undefined);
  };
  const sought = new Intl.ListFormat("en", { type: "disjunction" }).format(
    kinds.map((kind) => kindNames[kind]),
  );
  return (
    <>
      <SearchField
        autoFocus
        aria-label={`Search ${sought}`}
        placeholder={`Search ${sought}`}
        value={words}
        onChange={(event) => setWords(event.target.value)}
      />
      {error === undefined ? undefined : <Notice tone="error">{error}</Notice>}
      {found === undefined ? (
        <Spinner />
      ) : found.length === 0 ? undefined : (
        <Group>
          {found.map((known) => (
            <RowButton
              key={`${known.kind} ${known.id}`}
              before={<Face known={known} />}
              label={known.name}
              detail={known.detail}
              after={<UserPlus className="row-chevron" aria-hidden="true" />}
              disabled={busy || foundBy !== words}
              onClick={() => {
                if (known.kind === "server" || known.kind === "workspace") setWide(known);
                else void letIn(known);
              }}
            />
          ))}
        </Group>
      )}
      <Hint>
        {found?.length === 0 && error === undefined ? "Nobody else is found. " : undefined}
        {searchHints[messenger]}
      </Hint>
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

const placeIcons: Readonly<Record<Exclude<RuleKind, "person">, LucideIcon>> = {
  chat: MessagesSquare,
  channel: Hash,
  server: Server,
  workspace: Building2,
};

/** Someone's picture; without one a person's letters, or the sign of what a place is. */
function Face({ known: { kind, id, name, picture } }: { readonly known: Known }): ReactElement {
  const [lost, setLost] = useState<string>();
  if (picture !== undefined && picture !== lost) {
    return <img className="avatar" src={picture} alt="" onError={() => setLost(picture)} />;
  }
  if (kind === "person") return <Avatar id={id} name={name} />;
  return <IconTile icon={placeIcons[kind]} tone="gray" className="avatar" />;
}
