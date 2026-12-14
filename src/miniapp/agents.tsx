/**
 * The Agents page: a card per agent with its sign-in, and the restart that
 * makes open chats load what changed (MCP servers, skills, instructions).
 * Signing in happens in a private chat with the bot (`/login <agent>`),
 * where the agent's sign-in link or device code can be followed.
 */
import { type ReactElement, useState } from "react";
import { requestRestartAgents } from "./api.js";
import type { AgentView } from "./controller.js";
import { ConfirmDialog } from "./dialogs.js";
import { messageOf } from "./shared.js";
import { notifyHaptic } from "./telegram.js";
import { Group, Hint, Notice, Row, RowButton, SectionLabel, Spinner } from "./ui.js";

export function AgentsPage({ agents }: { readonly agents: readonly AgentView[] }): ReactElement {
  return (
    <>
      {agents.length === 0 ? <Hint>Wirebot runs no agents.</Hint> : undefined}
      {agents.map((agent) => (
        <AgentCard key={agent.id} agent={agent} />
      ))}
      <RestartAgents />
    </>
  );
}

function AgentCard({ agent }: { readonly agent: AgentView }): ReactElement {
  return (
    <section className="section">
      <Group>
        <Row
          before={
            <span
              className={`statusDot statusDot-${agent.signedIn ? "ready" : "degraded"}`}
              aria-hidden="true"
            />
          }
          label={agent.name}
          detail={agent.signIn}
          value={agent.signedIn ? "Signed in" : "Not signed in"}
        />
      </Group>
      {agent.signedIn ? undefined : (
        <Hint>
          To sign in, send <code>/login {agent.id}</code> to the bot in a private chat.
        </Hint>
      )}
    </section>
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
        <Notice tone="success">The agents restart as soon as their running turns finish.</Notice>
      ) : undefined}
      {restart.state === "failed" ? <Notice tone="error">{restart.error}</Notice> : undefined}
      <Group>
        <RowButton
          tone="primary"
          label="Restart agents"
          after={restarting ? <Spinner /> : undefined}
          disabled={restarting}
          onClick={() => setRestart({ state: "confirming" })}
        />
      </Group>
      <Hint>
        Open chats load changed MCP servers, skills and instructions when their agent restarts.
      </Hint>
      {restart.state === "confirming" ? (
        <ConfirmDialog
          title="Restart the agents?"
          description="Each agent restarts once its running turns finish, so nothing running is cut off."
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
