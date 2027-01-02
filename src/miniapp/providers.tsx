/**
 * The Providers page: each provider Wirebot works through (Codex, Claude…) with
 * its sign-in, and the restart that makes open chats load skills that changed.
 * Signing in happens in a private chat with the bot (`/login <provider>`),
 * where the provider's sign-in link or device code can be followed.
 */
import { RotateCw } from "lucide-react";
import { type ReactElement, useState } from "react";
import { commandText } from "../core/command-text.js";
import { call } from "./api.js";
import type { AgentView } from "./controller.js";
import { useAppData } from "./data.js";
import { ConfirmDialog } from "./dialogs.js";
import { useAction } from "./shared.js";
import {
  Avatar,
  CommandChip,
  Failure,
  Group,
  Hint,
  IconTile,
  Notice,
  Row,
  RowButton,
  SectionLabel,
  Spinner,
  StatusPill,
} from "./ui.js";

export function ProvidersPage({ agents }: { readonly agents: readonly AgentView[] }): ReactElement {
  const { provider } = useAppData();
  const waiting = agents.filter((agent) => !agent.signedIn);
  return (
    <>
      <section className="section">
        {agents.length === 0 ? (
          <Hint>Wirebot runs no providers.</Hint>
        ) : (
          <Group>
            {agents.map((agent) => (
              <Row
                key={agent.id}
                before={<Avatar id={agent.id} name={agent.name} />}
                label={agent.name}
                detail={agent.note}
                after={
                  <StatusPill tone={agent.signedIn ? "success" : "warning"}>
                    {agent.signedIn ? "Signed in" : "Not signed in"}
                  </StatusPill>
                }
              />
            ))}
          </Group>
        )}
        {waiting.map((agent) => (
          <div key={agent.id} className="callout">
            <span>To sign in to {agent.name}, send this to the bot in a private chat:</span>
            <CommandChip
              command={commandText({ channel: provider, isPrivate: true }, `login ${agent.id}`)}
            />
          </div>
        ))}
      </section>
      <RestartAgents />
    </>
  );
}

function RestartAgents(): ReactElement {
  const [step, setStep] = useState<"confirming" | "done">();
  const { busy, error, run, clear } = useAction(async () => {
    setStep(undefined);
    await call("restartAgents");
    setStep("done");
  });
  return (
    <section className="section">
      <SectionLabel>Restart</SectionLabel>
      {step === "done" ? (
        <Notice tone="success">The providers restart as soon as their running turns finish.</Notice>
      ) : undefined}
      <Failure error={error} />
      <Group>
        <RowButton
          tone="primary"
          before={<IconTile icon={RotateCw} tone="blue" />}
          label="Restart providers"
          after={busy ? <Spinner /> : undefined}
          disabled={busy}
          onClick={() => {
            clear();
            setStep("confirming");
          }}
        />
      </Group>
      <Hint>Open chats load new and changed skills when their provider restarts.</Hint>
      {step === "confirming" ? (
        <ConfirmDialog
          title="Restart the providers?"
          description="Each provider restarts once its running turns finish, so nothing running is cut off."
          busy={false}
          variant="primary"
          confirmLabel="Restart"
          onCancel={() => setStep(undefined)}
          onConfirm={() => void run()}
        />
      ) : undefined}
    </section>
  );
}
