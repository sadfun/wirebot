/**
 * The Access page: for each messenger its owner, whom they let in, and a field
 * to let in more. A change saves at once; whoever is taken off the list stays
 * there, out, to be put back, until the page is left.
 */
import { MessagesSquare, UserPlus, X } from "lucide-react";
import { type ReactElement, useEffect, useRef, useState } from "react";
import { isSame, type Known, type RuleKind } from "../core/access.js";
import { sleep } from "../shared/async.js";
import type { AccessView, MessengerAccess, ShownRule } from "./access.js";
import { AccessSearch, Face } from "./access-search.js";
import {
  effectOf,
  inOrder,
  isWide,
  messengerName,
  nameOf,
  thoseIn,
  whoElse,
} from "./access-words.js";
import { requestAccess, requestAsk, requestLetIn, requestShutOut } from "./api.js";
import { useAppData } from "./data.js";
import { ConfirmDialog } from "./dialogs.js";
import { messageOf } from "./shared.js";
import { askInTelegram, canAskInTelegram, notifyHaptic } from "./telegram.js";
import {
  Badge,
  Button,
  Group,
  Hint,
  LoadingState,
  Notice,
  Row,
  SectionLabel,
  Spinner,
  StatusPill,
} from "./ui.js";

/** Makes a change and keeps what it answers; `what` says which one is under way. */
type Change = (what: string, send: () => Promise<AccessView>) => Promise<AccessView>;

export function AccessPage(): ReactElement {
  const { access, accessError, setAccess, reloadAccess } = useAppData();
  // One at a time: each answer is the whole view, and an older one would undo a later one.
  const [changing, setChanging] = useState<string>();
  const isAsking = useRef(false);
  // Others may have been let in since the app was opened, or a messenger connected.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once each time the page is opened.
  useEffect(() => {
    if (access === undefined) return;
    isAsking.current = true;
    requestAccess().then(
      (view) => {
        if (isAsking.current) setAccess(view);
      },
      () => undefined,
    );
    return () => {
      isAsking.current = false;
    };
  }, []);
  const change: Change = async (what, send) => {
    isAsking.current = false;
    setChanging(what);
    try {
      const view = await send();
      setAccess(view);
      notifyHaptic("success");
      return view;
    } catch (error) {
      notifyHaptic("error");
      throw error;
    } finally {
      setChanging(undefined);
    }
  };
  if (access === undefined) {
    return (
      <LoadingState
        header={accessError === undefined ? "Loading who is let in" : "Couldn’t load who is let in"}
        description="Asking the messengers for names and pictures…"
        error={accessError}
        onRetry={reloadAccess}
      />
    );
  }
  return (
    <>
      <section className="section">
        {access.guarded ? undefined : (
          <Notice tone="warning">
            Nothing here keeps the agents from this list: whoever you let in can have an agent
            change it, and do anything else on this machine. Let in only those you trust with all of
            it. Wirebot’s Docker image on a recent Linux (5.19 or newer) prevents this.
          </Notice>
        )}
        <Hint>
          Everyone let in shares the chats’ history, MCP servers, skills and files with you. Only
          the owner reaches these settings. Whoever needs to be kept apart gets a Wirebot of their
          own.
        </Hint>
      </section>
      {access.messengers.map((messenger) => (
        <MessengerSection
          key={messenger.id}
          messenger={messenger}
          changing={changing}
          change={change}
        />
      ))}
    </>
  );
}

interface Said {
  readonly tone: "success" | "warning" | "error";
  readonly text: string;
}

interface MessengerSectionProps {
  readonly messenger: MessengerAccess;
  readonly changing: string | undefined;
  readonly change: Change;
}

function MessengerSection({ messenger, changing, change }: MessengerSectionProps): ReactElement {
  const { id, connected, owner, kinds } = messenger;
  const name = messengerName(id);
  const keyOf = (known: Known): string => `${id} ${known.kind} ${known.id}`;
  const [said, setSaid] = useState<Said>();
  /** Taken off the list here; one that is put back is on it again. */
  const [taken, setTaken] = useState<readonly ShownRule[]>([]);
  const out = taken.filter((rule) => !messenger.rules.some((other) => isSame(rule, other)));
  const [failed, setFailed] = useState<{ readonly key: string; readonly error: string }>();
  /** Chosen to be let in, and so many that it takes a second word. */
  const [wide, setWide] = useState<Known>();

  const letIn = async (known: Known): Promise<void> => {
    setSaid(undefined);
    try {
      await change(keyOf(known), async () => await requestLetIn(id, known));
      const there = known.kind === "person" || known.kind === "workspace" ? "" : " there";
      setSaid({ tone: "success", text: `${thoseIn(known)} can write to the bot${there} now.` });
    } catch (error) {
      setSaid({ tone: "error", text: messageOf(error) });
    } finally {
      setWide(undefined);
    }
  };
  /** Take a rule out, or put it back. */
  const turn = async (rule: ShownRule): Promise<void> => {
    const key = keyOf(rule);
    const send = out.includes(rule) ? requestLetIn : requestShutOut;
    setSaid(undefined);
    setFailed(undefined);
    try {
      await change(key, async () => await send(id, rule));
      setTaken((current) => [...current.filter((other) => !isSame(rule, other)), rule]);
    } catch (error) {
      setFailed({ key, error: messageOf(error) });
    }
  };
  const rules = inOrder([...messenger.rules, ...out], kinds);

  return (
    <section className="section" aria-label={name}>
      <SectionLabel
        action={connected ? undefined : <StatusPill tone="warning">Not connected</StatusPill>}
      >
        {name}
      </SectionLabel>
      {owner !== undefined ? undefined : (
        <Notice tone="warning">
          Nobody is Wirebot’s owner in {name}, so nobody there can open these settings. Set{" "}
          <code>{`${id.toUpperCase()}_OWNER_ID`}</code> to your own ID in <code>.env</code> and
          restart Wirebot.
        </Notice>
      )}
      <Hint>{whoElse(messenger)}</Hint>
      {connected ? (
        <>
          <AccessSearch
            messenger={messenger}
            busy={changing !== undefined}
            onPick={(known) => {
              if (isWide(known.kind)) setWide(known);
              else void letIn(known);
            }}
          />
          {canAskInTelegram && id === "telegram" && messenger.asks.length > 0 ? (
            <TelegramChoice messenger={messenger} change={change} onSaid={setSaid} />
          ) : undefined}
        </>
      ) : (
        <Hint>
          Wirebot cannot reach {name} now. You can take people off the list; letting more in has to
          wait until it is connected again.
        </Hint>
      )}
      {said === undefined ? undefined : <Notice tone={said.tone}>{said.text}</Notice>}
      {owner === undefined && rules.length === 0 ? undefined : (
        <Group>
          {owner === undefined ? undefined : (
            <Row
              before={<Face known={owner} />}
              label={
                <>
                  {nameOf(owner)}
                  <Badge tone="accent">Owner</Badge>
                </>
              }
              detail={owner.detail}
            />
          )}
          {rules.map((rule) => {
            const key = keyOf(rule);
            return (
              <RuleRow
                key={`${key} ${rule.fixed}`}
                rule={rule}
                messenger={id}
                isOut={out.includes(rule)}
                error={failed?.key === key ? failed.error : undefined}
                busy={changing === key}
                disabled={changing !== undefined}
                onTurn={() => void turn(rule)}
              />
            );
          })}
        </Group>
      )}
      {wide === undefined ? undefined : (
        <ConfirmDialog
          title={`Let in everyone ${wide.kind === "server" ? "on" : "in"} ${nameOf(wide)}?`}
          description={`${effectOf(wide.kind, id)}, will be able to have Wirebot’s agents work for them, and share your chats’ history, MCP servers, skills and files.`}
          error={undefined}
          busy={changing !== undefined}
          variant="primary"
          confirmLabel="Let everyone in"
          onCancel={() => setWide(undefined)}
          onConfirm={() => void letIn(wide)}
        />
      )}
    </section>
  );
}

interface RuleRowProps {
  readonly rule: ShownRule;
  readonly messenger: string;
  readonly isOut: boolean;
  readonly error: string | undefined;
  readonly busy: boolean;
  /** A change is under way, of this rule or of another. */
  readonly disabled: boolean;
  readonly onTurn: () => void;
}

function RuleRow(props: RuleRowProps): ReactElement {
  const { rule, isOut, busy } = props;
  const name = nameOf(rule);
  const facts = [
    rule.detail,
    rule.kind === "person" ? undefined : effectOf(rule.kind, props.messenger),
  ];
  return (
    <Row
      tone={isOut ? "muted" : undefined}
      className={isOut ? "row-out" : undefined}
      before={<Face known={rule} />}
      label={name}
      detail={
        props.error !== undefined ? (
          <span className="text-danger">{props.error}</span>
        ) : isOut ? (
          "Not let in any more"
        ) : (
          facts.filter((fact) => fact !== undefined).join(" · ") || undefined
        )
      }
      after={
        rule.fixed ? (
          <Badge>Set in .env</Badge>
        ) : (
          <Button
            variant={isOut ? "secondary" : "plain"}
            size="s"
            className={isOut ? undefined : "btn-icon btn-quiet"}
            aria-label={isOut ? `Let ${name} in again` : `Remove ${name}`}
            title={isOut ? undefined : "Remove"}
            // Its own change leaves it the focus, which a button that is off loses.
            disabled={props.disabled && !busy}
            onClick={busy ? undefined : props.onTurn}
          >
            {busy ? <Spinner /> : isOut ? "Undo" : <X aria-hidden="true" />}
          </Button>
        )
      }
    />
  );
}

/** How often, and how many times, to look for those picked in Telegram: it tells the bot, and not the page. */
const pickedMs = 1_000;
const pickedLooks = 8;

interface TelegramChoiceProps {
  readonly messenger: MessengerAccess;
  readonly change: Change;
  readonly onSaid: (said: Said | undefined) => void;
}

/** Telegram's own lists of the owner's people and groups, which no bot can search. */
function TelegramChoice({ messenger, change, onSaid }: TelegramChoiceProps): ReactElement {
  const [asking, setAsking] = useState<RuleKind>();
  /** Who is let in that was not before. */
  const picked = (view: AccessView): readonly Known[] =>
    (view.messengers.find(({ id }) => id === messenger.id)?.rules ?? []).filter(
      (rule) => !messenger.rules.some((other) => isSame(rule, other)),
    );
  const look = async (): Promise<AccessView> => {
    for (let looks = 1; ; looks += 1) {
      await sleep(pickedMs);
      const view = await requestAccess();
      if (looks === pickedLooks || picked(view).length > 0) return view;
    }
  };
  const choose = async (kind: RuleKind): Promise<void> => {
    setAsking(kind);
    onSaid(undefined);
    try {
      if (!(await askInTelegram(await requestAsk(messenger.id, kind)))) return;
      const names = picked(await change("picked", look)).map(nameOf);
      onSaid(
        names.length === 0
          ? { tone: "warning", text: "Nobody was added. Whom you picked may be let in already." }
          : { tone: "success", text: `Let in: ${names.join(", ")}.` },
      );
    } catch (error) {
      onSaid({ tone: "error", text: messageOf(error) });
    } finally {
      setAsking(undefined);
    }
  };
  return (
    <div className="finder-ask">
      {messenger.asks.map((kind) => (
        <Button
          key={kind}
          variant="secondary"
          size="s"
          loading={asking === kind}
          disabled={asking !== undefined}
          onClick={() => void choose(kind)}
        >
          {asking === kind ? undefined : kind === "person" ? (
            <UserPlus aria-hidden="true" />
          ) : (
            <MessagesSquare aria-hidden="true" />
          )}
          {kind === "person" ? "Choose people…" : "Choose a group…"}
        </Button>
      ))}
    </div>
  );
}
