/**
 * How agents talk in the chats: all their work streamed there, or only what
 * they choose to say. A card for each mode, with the same talk drawn as it
 * looks in that mode. The choice saves at once.
 */
import { Brain, Check, FileText, type LucideIcon, Pencil, Terminal } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import type { CommunicationMode } from "../core/settings-store.js";
import { call } from "./api.js";
import { cn } from "./cn.js";
import { useAppData } from "./data.js";
import { useAction } from "./shared.js";
import { Failure, Hint, Section } from "./ui.js";

interface Mode {
  readonly id: CommunicationMode;
  readonly name: string;
  readonly description: string;
  readonly chat: ReactElement;
}

const modes: readonly Mode[] = [
  {
    id: "thread",
    name: "Thread mode",
    description: "Directly proxying chat with AI",
    chat: (
      <>
        <Bubble mine>Why is the build red?</Bubble>
        <Bubble>
          <Step icon={Brain}>The log should say which test…</Step>
          <Step icon={Terminal} code>
            bun test --bail
          </Step>
          <Step icon={FileText} code>
            Read dates.test.ts
          </Step>
          <Step icon={Pencil} code>
            Edit dates.test.ts
          </Step>
          <span className="stack modeChat-answer">
            <i />
            <i />
            <i />
          </span>
        </Bubble>
      </>
    ),
  },
  {
    id: "bot",
    name: "Bot mode",
    description: "Hides technical details, communicates like a teammate",
    chat: (
      <>
        <Bubble mine>Why is the build red?</Bubble>
        <Bubble>Checking now.</Bubble>
        <Bubble>A test had last year’s date in it. Fixed, the build is green again ✅</Bubble>
        <Bubble mine>Thanks!</Bubble>
      </>
    ),
  },
];

export function CommunicationPage(): ReactElement {
  const { settings } = useAppData();
  const { busy, doing, error, run } = useAction(async (communicationMode: CommunicationMode) => {
    const view = await call("updateSettings", { communicationMode });
    settings.update(() => view);
  });
  const current = doing ?? settings.value?.communicationMode;
  return (
    <Section>
      <div className="modePicker" role="radiogroup" aria-label="Communication mode">
        {modes.map(({ id, name, description, chat }) => (
          // biome-ignore lint/a11y/useSemanticElements: a card with a drawing, not a bare radio.
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={current === id}
            className="card agentCard modeCard"
            disabled={busy}
            onClick={() => {
              if (current !== id) void run(id);
            }}
          >
            <span className="modeChat" aria-hidden="true">
              {chat}
            </span>
            <span className="modeCard-label">
              <span className="stack agentCard-copy">
                <span className="agentCard-name">{name}</span>
                <span className="agentCard-status">{description}</span>
              </span>
              <span className="tile agentCard-check" aria-hidden="true">
                {current === id ? <Check /> : undefined}
              </span>
            </span>
          </button>
        ))}
      </div>
      <Failure error={error} />
      <Hint>
        An open chat stays as it began: send /new there to change it. Questions, approvals and the
        results of scheduled runs come in both modes.
      </Hint>
    </Section>
  );
}

function Bubble({
  mine,
  children,
}: {
  readonly mine?: boolean;
  readonly children: ReactNode;
}): ReactElement {
  return <span className={cn("modeChat-bubble", mine && "modeChat-mine")}>{children}</span>;
}

/** A line of the work that Thread mode shows. */
function Step({
  icon: Icon,
  code,
  children,
}: {
  readonly icon: LucideIcon;
  readonly code?: boolean;
  readonly children: ReactNode;
}): ReactElement {
  return (
    <span className={cn("modeChat-step", code && "modeChat-code")}>
      <Icon />
      <span className="oneLine">{children}</span>
    </span>
  );
}
