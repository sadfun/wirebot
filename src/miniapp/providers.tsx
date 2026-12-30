/**
 * The Providers page: each provider Wirebot works through (Codex, Claude…) with
 * its sign-in, and the restart that makes open chats load skills that changed.
 * Signing in happens in a private chat with the bot (`/login <provider>`),
 * where the provider's sign-in link or device code can be followed.
 */
import { RotateCw } from "lucide-react";
import { type ReactElement, useState } from "react";
import { commandText } from "../core/command-text.js";
import { requestRestartAgents } from "./api.js";
import type { AgentView } from "./controller.js";
import { useOpenedBot } from "./data.js";
import { ConfirmDialog } from "./dialogs.js";
import { messageOf } from "./shared.js";
import { notifyHaptic } from "./telegram.js";
import {
  Avatar,
  CommandChip,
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
  const bot = useOpenedBot();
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
        {bot === undefined && waiting.length > 0 ? (
          <Hint>
            People sign in through the workspace’s bot, and it has none. Connect one in Workspaces.
          </Hint>
        ) : undefined}
        {(bot === undefined ? [] : waiting).map((agent) => (
          <div key={agent.id} className="callout">
            <span>
              To sign in to {agent.name}, send this to {bot?.name ?? "the bot"} in a private chat:
            </span>
            <CommandChip
              command={commandText(
                { channel: bot?.channel ?? "", isPrivate: true },
                `login ${agent.id}`,
              )}
            />
          </div>
        ))}
      </section>
      <RestartAgents />
    </>
  );
}

type Restart =
  | { readonly state: "idle" }
  | { readonly state: "confirming" }
  | { readonly state: "restarting" }
  | { readonly state: "done" }
  | { readonly state: "failed"; readonly error: string };

function RestartAgents(): ReactElement {
  const [restart, setRestart] = useState<Restart>({ state: "idle" });
  const run = async (): Promise<void> => {
    setRestart({ state: "restarting" });
    try {
      await requestRestartAgents();
      setRestart({ state: "done" });
      notifyHaptic("success");
    } catch (error) {
      setRestart({ state: "failed", error: messageOf(error) });
      notifyHaptic("error");
    }
  };
  const restarting = restart.state === "restarting";
  return (
    <section className="section">
      <SectionLabel>Restart</SectionLabel>
      {restart.state === "done" ? (
        <Notice tone="success">The providers restart as soon as their running turns finish.</Notice>
      ) : undefined}
      {restart.state === "failed" ? <Notice tone="error">{restart.error}</Notice> : undefined}
      <Group>
        <RowButton
          tone="primary"
          before={<IconTile icon={RotateCw} tone="blue" />}
          label="Restart providers"
          after={restarting ? <Spinner /> : undefined}
          disabled={restarting}
          onClick={() => setRestart({ state: "confirming" })}
        />
      </Group>
      <Hint>Open chats load new and changed skills when their provider restarts.</Hint>
      {restart.state === "confirming" ? (
        <ConfirmDialog
          title="Restart the providers?"
          description="Each provider restarts once its running turns finish, so nothing running is cut off."
          error={undefined}
          busy={false}
          variant="primary"
          confirmLabel="Restart"
          onCancel={() => setRestart({ state: "idle" })}
          onConfirm={() => void run()}
        />
      ) : undefined}
    </section>
  );
}
