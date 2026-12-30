/**
 * The Workspaces pages of Settings: the list, where one is made and all are
 * kept apart, and a page for each with its name, its bots, and the skills and
 * MCP servers it takes from the others. Each change saves at once and answers
 * with all the workspaces again; both pages also ask for them every few
 * seconds, as a bot made in Telegram connects by itself. What a workspace that
 * runs cannot take on restarts Wirebot, and the app says so (`SettingsApp`).
 */
import { BookOpen, Layers, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { type FormEvent, type ReactElement, useId, useState } from "react";
import type { MessengerVariable } from "../config/env.js";
import type { McpServerSetting } from "../core/settings-store.js";
import { capitalize } from "../shared/text.js";
import type { WorkspaceChanges } from "../workspaces/store.js";
import type { WorkspaceView } from "../workspaces/workspaces.js";
import {
  ApiError,
  requestCreateWorkspace,
  requestDeleteWorkspace,
  requestIsolation,
  requestSkills,
  requestTelegramBotLink,
  requestUpdateWorkspace,
  requestWorkspaceSettings,
} from "./api.js";
import { cn } from "./cn.js";
import { useAppData, useWorkspaces, workspacesRefreshMs } from "./data.js";
import { ConfirmDialog, Sheet } from "./dialogs.js";
import { McpServerIcon } from "./mcp-servers.js";
import { navigate, type Route, routeLink } from "./route.js";
import type { WorkspacesView } from "./server.js";
import { messageOf, useAsync, usePolling } from "./shared.js";
import { confirmDiscardChanges, notifyHaptic, useUnsavedChanges, webApp } from "./telegram.js";
import {
  Button,
  ButtonLink,
  Field,
  Group,
  Hint,
  IconTile,
  LoadingState,
  Notice,
  Placeholder,
  Row,
  RowButton,
  RowLink,
  SectionLabel,
  StatusPill,
  ToggleRow,
} from "./ui.js";

export const workspacesRoute: Route = { tab: "settings", detail: "workspaces" };
const workspaceRoute = (id: string): Route => ({ ...workspacesRoute, item: id });

interface Change {
  /** What is being changed, by the name its caller gave it. */
  readonly busy: string | undefined;
  readonly error: unknown;
  /** What to say of the error. */
  readonly message: string | undefined;
  readonly clear: () => void;
  /** Makes one change at a time and keeps the workspaces it answers with; undefined when it was not made. */
  readonly run: <Answer extends WorkspacesView>(
    what: string,
    change: () => Promise<Answer>,
  ) => Promise<Answer | undefined>;
}

function useChange(): Change {
  const { setView } = useWorkspaces();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<unknown>();
  return {
    busy,
    error,
    message: error === undefined ? undefined : messageOf(error),
    clear: () => setError(undefined),
    run: async (what, change) => {
      if (busy !== undefined) return undefined;
      setBusy(what);
      setError(undefined);
      try {
        const answer = await change();
        setView(answer);
        notifyHaptic("success");
        return answer;
      } catch (reason) {
        setError(reason);
        notifyHaptic("error");
        return undefined;
      } finally {
        setBusy(undefined);
      }
    },
  };
}

function ErrorNotice({
  message,
}: {
  readonly message: string | undefined;
}): ReactElement | undefined {
  return message === undefined ? undefined : <Notice tone="error">{message}</Notice>;
}

/** The page of the workspace with this id, or the list of all. */
export function Workspaces({ id }: { readonly id: string | undefined }): ReactElement {
  const { view, error, reload } = useWorkspaces();
  usePolling(reload, workspacesRefreshMs);
  if (view === undefined) {
    return (
      <LoadingState
        header={error === undefined ? "Loading workspaces" : "Couldn’t load workspaces"}
        error={error}
        onRetry={() => void reload()}
      />
    );
  }
  if (id === undefined) return <WorkspacesPage view={view} />;
  const workspace = view.workspaces.find((candidate) => candidate.id === id);
  if (workspace === undefined) {
    return (
      <Placeholder
        icon={Layers}
        header="Workspace not found"
        description="It may have been deleted."
      />
    );
  }
  return <WorkspacePage workspace={workspace} workspaces={view.workspaces} />;
}

function WorkspacesPage({ view }: { readonly view: WorkspacesView }): ReactElement {
  const [creating, setCreating] = useState(false);
  return (
    <>
      <section className="section">
        <Group>
          {view.workspaces.map((workspace) => (
            <RowLink
              key={workspace.id}
              before={<IconTile icon={Layers} tone={workspace.isMain ? "blue" : "coral"} />}
              label={workspace.name}
              detail={botsSummary(workspace)}
              after={<WorkspaceState workspace={workspace} />}
              chevron
              {...routeLink(workspaceRoute(workspace.id))}
            />
          ))}
          <RowButton
            tone="primary"
            before={<IconTile icon={Plus} tone="blue" />}
            label="New workspace"
            onClick={() => setCreating(true)}
          />
        </Group>
        <Hint>
          Each workspace has its own bots, files, accounts, providers’ sign-ins and settings. The
          bot you write to decides which one works for you.
        </Hint>
      </section>
      <Isolation {...view.isolation} />
      {creating ? <NewWorkspace onClose={() => setCreating(false)} /> : undefined}
    </>
  );
}

function botsSummary({ bots }: WorkspaceView): string {
  if (bots.length === 0) return "No bot yet";
  return bots.map(({ messenger, name }) => name ?? capitalize(messenger)).join(", ");
}

/** Said only of one that does not run as it should; of one without a bot, its row says so. */
function WorkspaceState({
  workspace: { state },
}: {
  readonly workspace: WorkspaceView;
}): ReactElement | undefined {
  if (state === "running" || state === "idle") return undefined;
  return state === "failed" ? (
    <StatusPill tone="danger">Not running</StatusPill>
  ) : (
    <StatusPill tone="neutral">Starting</StatusPill>
  );
}

function Isolation({ on, fixed, problem }: WorkspacesView["isolation"]): ReactElement {
  const { busy, message, clear, run } = useChange();
  const [wanted, setWanted] = useState<boolean>();
  const close = (): void => {
    setWanted(undefined);
    clear();
  };
  const change = async (next: boolean): Promise<void> => {
    if (await run("isolation", () => requestIsolation(next))) close();
  };
  return (
    <section className="section">
      <Group>
        <ToggleRow
          id="wirebot-isolation"
          before={<IconTile icon={ShieldCheck} tone="green" />}
          label="Isolate workspaces"
          detail={fixed ? "Set by WIREBOT_ISOLATION in the environment." : problem}
          checked={on}
          disabled={fixed || (problem !== undefined && !on)}
          busy={busy !== undefined}
          onChange={setWanted}
        />
      </Group>
      <Hint>
        The system then keeps each workspace’s programs to its own files. They also lose sudo, so
        what they install goes to the workspace’s home folder.
      </Hint>
      {wanted === undefined ? undefined : (
        <ConfirmDialog
          title={wanted ? "Isolate the workspaces?" : "Stop isolating the workspaces?"}
          description="Wirebot restarts now, which takes up to a minute. What is running goes on after that."
          error={message}
          busy={busy !== undefined}
          variant="primary"
          confirmLabel={wanted ? "Isolate" : "Stop isolating"}
          onCancel={close}
          onConfirm={() => void change(wanted)}
        />
      )}
    </section>
  );
}

function NewWorkspace({ onClose }: { readonly onClose: () => void }): ReactElement {
  const { busy, message, run } = useChange();
  const [name, setName] = useState("");
  const formId = useId();
  const create = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const made = await run("create", () => requestCreateWorkspace({ name }));
    if (made === undefined) return;
    onClose();
    navigate(workspaceRoute(made.id));
  };
  return (
    <Sheet
      title="New workspace"
      onClose={() => {
        if (busy === undefined) onClose();
      }}
      footer={
        <Button
          size="l"
          stretched
          type="submit"
          form={formId}
          loading={busy !== undefined}
          disabled={name.trim().length === 0}
        >
          Create
        </Button>
      }
    >
      <form id={formId} className="stack" onSubmit={(event) => void create(event)}>
        <Field
          label="Name"
          htmlFor="workspace-new-name"
          hint="Such as a job, a project or your personal life. You give it a bot next."
          issue={message}
        >
          <input
            id="workspace-new-name"
            className={cn("control", message !== undefined && "control-error")}
            autoComplete="off"
            maxLength={64}
            placeholder="Work"
            readOnly={busy !== undefined}
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
          />
        </Field>
      </form>
    </Sheet>
  );
}

interface WorkspaceProps {
  readonly workspace: WorkspaceView;
}

interface WorkspacePageProps extends WorkspaceProps {
  readonly workspaces: readonly WorkspaceView[];
}

function WorkspacePage({ workspace, workspaces }: WorkspacePageProps): ReactElement {
  const main = workspaces.find(({ isMain }) => isMain);
  return (
    <>
      {workspace.problem === undefined ? undefined : (
        <Notice tone="error">It does not run: {workspace.problem}</Notice>
      )}
      {workspace.bots.map(({ messenger, problem }) =>
        problem === undefined ? undefined : (
          <Notice key={messenger} tone="error">
            Its {capitalize(messenger)} bot does not work: {problem}
          </Notice>
        ),
      )}
      <WorkspaceName workspace={workspace} />
      <Bots workspace={workspace} />
      {workspace.isMain || main === undefined ? undefined : (
        <WorkspaceSkills workspace={workspace} main={main} />
      )}
      <WorkspaceMcpServers
        workspace={workspace}
        others={workspaces.filter((other) => other !== workspace)}
      />
      {workspace.isMain ? undefined : <DeleteWorkspace workspace={workspace} />}
    </>
  );
}

function WorkspaceName({ workspace }: WorkspaceProps): ReactElement {
  const { busy, message, clear, run } = useChange();
  const [draft, setDraft] = useState<string>();
  const dirty = draft !== undefined && draft.trim() !== workspace.name;
  useUnsavedChanges(dirty);
  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!dirty) return;
    if (await run("name", () => requestUpdateWorkspace(workspace.id, { name: draft }))) {
      setDraft(undefined);
    }
  };
  return (
    <form className="section" onSubmit={(event) => void save(event)}>
      <Field label="Name" htmlFor="workspace-name" issue={message}>
        <div className="workspaceName">
          <input
            id="workspace-name"
            className={cn("control", message !== undefined && "control-error")}
            autoComplete="off"
            maxLength={64}
            readOnly={busy !== undefined}
            value={draft ?? workspace.name}
            onChange={(event) => {
              setDraft(event.currentTarget.value);
              clear();
            }}
          />
          {dirty ? (
            <Button type="submit" loading={busy !== undefined} disabled={draft.trim() === ""}>
              Save
            </Button>
          ) : undefined}
        </div>
      </Field>
    </form>
  );
}

interface BotField {
  readonly variable: MessengerVariable;
  readonly label: string;
  readonly hint: string;
  readonly placeholder: string;
  readonly optional?: true;
}

interface Messenger {
  readonly id: string;
  readonly name: string;
  readonly fields: readonly BotField[];
}

const userIdsHint = "Their user IDs, separated by commas.";
const adminsHint =
  "Of these people, who may sign in providers and change settings. Empty: all of them.";

const messengers: readonly Messenger[] = [
  {
    id: "telegram",
    name: "Telegram",
    fields: [
      {
        variable: "TELEGRAM_BOT_TOKEN",
        label: "Bot token",
        hint: "From @BotFather.",
        placeholder: "123456:ABC…",
      },
      {
        variable: "TELEGRAM_ALLOWED_USER_IDS",
        label: "Who may use it",
        hint: `${userIdsHint} All of them are admins.`,
        placeholder: "123456789",
      },
    ],
  },
  {
    id: "slack",
    name: "Slack",
    fields: [
      {
        variable: "SLACK_BOT_TOKEN",
        label: "Bot token",
        hint: "From the app’s OAuth & Permissions page.",
        placeholder: "xoxb-…",
      },
      {
        variable: "SLACK_APP_TOKEN",
        label: "App-level token",
        hint: "From the app’s Basic Information page, with connections:write.",
        placeholder: "xapp-…",
      },
      {
        variable: "SLACK_ALLOWED_USER_IDS",
        label: "Who may use it",
        hint: `${userIdsHint} * for every member.`,
        placeholder: "U0123456789",
      },
      {
        variable: "SLACK_ADMIN_USER_IDS",
        label: "Admins",
        hint: adminsHint,
        placeholder: "U0123456789",
        optional: true,
      },
    ],
  },
  {
    id: "discord",
    name: "Discord",
    fields: [
      {
        variable: "DISCORD_BOT_TOKEN",
        label: "Bot token",
        hint: "From the application’s Bot page.",
        placeholder: "MTIz…",
      },
      {
        variable: "DISCORD_ALLOWED_USER_IDS",
        label: "Who may use it",
        hint: userIdsHint,
        placeholder: "123456789012345678",
      },
      {
        variable: "DISCORD_ADMIN_USER_IDS",
        label: "Admins",
        hint: adminsHint,
        placeholder: "123456789012345678",
        optional: true,
      },
    ],
  },
];

function Bots({ workspace }: WorkspaceProps): ReactElement {
  const [openedId, setOpenedId] = useState<string>();
  const opened = messengers.find(({ id }) => id === openedId);
  const connected = (id: string): string | undefined => {
    const bot = workspace.bots.find(({ messenger }) => messenger === id);
    if (bot === undefined) return undefined;
    if (bot.problem !== undefined || workspace.state === "failed") return "Not working";
    // It has its name from the messenger.
    return bot.name ?? "Connecting";
  };
  return (
    <section className="section">
      <SectionLabel>Bots</SectionLabel>
      <Group>
        {messengers.map(({ id, name }) =>
          workspace.isMain ? (
            <Row key={id} label={name} value={connected(id) ?? "Not connected"} />
          ) : (
            <RowButton
              key={id}
              label={name}
              value={connected(id) ?? "Connect"}
              chevron
              onClick={() => setOpenedId(id)}
            />
          ),
        )}
      </Group>
      <Hint>
        {workspace.isMain
          ? "The main workspace’s bots come from Wirebot’s environment, such as its .env file."
          : "A bot works in one workspace alone, so this one needs a bot of its own."}
      </Hint>
      {opened === undefined ? undefined : (
        <BotEditor
          key={opened.id}
          workspace={workspace}
          messenger={opened}
          onClose={() => setOpenedId(undefined)}
        />
      )}
    </section>
  );
}

interface BotEditorProps extends WorkspaceProps {
  readonly messenger: Messenger;
  readonly onClose: () => void;
}

/** A messenger's variables. A token is never shown again: an empty field keeps the one there is. */
function BotEditor({ workspace, messenger, onClose }: BotEditorProps): ReactElement {
  const { busy, error, message, run } = useChange();
  const [draft, setDraft] = useState<Partial<Record<MessengerVariable, string>>>({});
  const formId = useId();
  const isConnected = workspace.bots.some((bot) => bot.messenger === messenger.id);
  const dirty = Object.keys(draft).length > 0;
  useUnsavedChanges(dirty);
  const isWhole = messenger.fields.every(
    ({ variable, optional }) => optional || (draft[variable] ?? workspace.variables[variable]),
  );
  const close = (): void => {
    if (busy !== undefined) return;
    if (!dirty) onClose();
    else void confirmDiscardChanges().then((confirmed) => confirmed && onClose());
  };
  const issues = new Map(
    error instanceof ApiError ? error.issues?.map(({ path, message }) => [path, message]) : [],
  );
  const isAtField = messenger.fields.some(({ variable }) => issues.has(variable));
  const save = async (what: string, bots: WorkspaceChanges["bots"]): Promise<void> => {
    if (await run(what, () => requestUpdateWorkspace(workspace.id, { bots }))) onClose();
  };
  return (
    <Sheet
      title={`${messenger.name} bot`}
      description={workspace.name}
      onClose={close}
      footer={
        <Button
          size="l"
          stretched
          type="submit"
          form={formId}
          loading={busy === "save"}
          disabled={!dirty || !isWhole || busy !== undefined}
        >
          {isConnected ? "Save" : "Connect"}
        </Button>
      }
    >
      <form
        id={formId}
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          void save("save", draft);
        }}
      >
        {messenger.id === "telegram" && !isConnected ? (
          <NewTelegramBot workspace={workspace} />
        ) : undefined}
        {messenger.fields.map(({ variable, label, hint, placeholder }) => {
          const stored = workspace.variables[variable];
          const isSecret = stored === true;
          const issue = issues.get(variable);
          return (
            <Field key={variable} label={label} htmlFor={variable} hint={hint} issue={issue}>
              <input
                id={variable}
                className={cn("control", issue !== undefined && "control-error")}
                type={variable.endsWith("_TOKEN") ? "password" : "text"}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={isSecret ? "Unchanged" : placeholder}
                disabled={busy !== undefined}
                value={draft[variable] ?? (isSecret ? "" : (stored ?? ""))}
                onChange={(event) => {
                  const { value } = event.currentTarget;
                  const { [variable]: _before, ...rest } = draft;
                  const same = value === (isSecret ? "" : (stored ?? ""));
                  setDraft(same ? rest : { ...rest, [variable]: value });
                }}
              />
            </Field>
          );
        })}
        {isAtField ? undefined : <ErrorNotice message={message} />}
        {workspace.state === "idle" ? undefined : (
          <Hint>
            A change here restarts Wirebot, which takes up to a minute. What is running goes on
            after that, unless you take away its bot or its person.
          </Hint>
        )}
        {isConnected ? (
          <Button
            variant="danger"
            size="l"
            stretched
            loading={busy === "disconnect"}
            disabled={busy !== undefined}
            onClick={() =>
              void save(
                "disconnect",
                Object.fromEntries(messenger.fields.map(({ variable }) => [variable, ""])),
              )
            }
          >
            Disconnect the bot
          </Button>
        ) : undefined}
      </form>
    </Sheet>
  );
}

/** Telegram makes the bot in a few taps, and Wirebot connects it by itself. */
function NewTelegramBot({ workspace: { id, name } }: WorkspaceProps): ReactElement {
  const { value: url, error } = useAsync(() => requestTelegramBotLink(id), [id, name]);
  if (error !== undefined) return <Hint>{error}</Hint>;
  return (
    <div className="section">
      <ButtonLink
        size="l"
        href={url}
        target="_blank"
        rel="noreferrer"
        aria-disabled={url === undefined}
        onClick={(event) => {
          if (url === undefined || webApp?.openTelegramLink === undefined) return;
          event.preventDefault();
          webApp.openTelegramLink(url);
        }}
      >
        Create a bot in Telegram
      </ButtonLink>
      <Hint>
        It connects by itself, with you as its user. Leave the name in Telegram’s form as it is:
        Wirebot tells by it whose the bot is. Or enter one you have:
      </Hint>
    </div>
  );
}

interface WorkspaceSkillsProps extends WorkspaceProps {
  readonly main: WorkspaceView;
}

function WorkspaceSkills({ workspace, main }: WorkspaceSkillsProps): ReactElement {
  const { reloadSkills } = useAppData();
  const { opened } = useWorkspaces();
  const { busy, message, run } = useChange();
  const { value: skills, error: loadError } = useAsync(
    async () => (await requestSkills(main.id)).filter(({ origin }) => origin === "own"),
    [main.id],
  );
  const change = async (name: string, on: boolean): Promise<void> => {
    const others = workspace.skills.filter((skill) => skill !== name);
    const next = on ? [...others, name] : others;
    const done = await run(name, () => requestUpdateWorkspace(workspace.id, { skills: next }));
    if (done && opened?.id === workspace.id) reloadSkills();
  };
  return (
    <section className="section">
      <SectionLabel>Skills from {main.name}</SectionLabel>
      <ErrorNotice message={message} />
      {skills === undefined ? (
        <Hint>{loadError ?? "Loading…"}</Hint>
      ) : skills.length === 0 ? (
        <Hint>{main.name} has no skills of its own to share.</Hint>
      ) : (
        <Group>
          {skills.map(({ name, description }) => (
            <ToggleRow
              key={name}
              id={`workspace-skill-${name}`}
              before={<IconTile icon={BookOpen} tone="blue" />}
              label={name}
              detail={description}
              checked={workspace.skills.includes(name)}
              disabled={busy !== undefined}
              busy={busy === name}
              onChange={(on) => void change(name, on)}
            />
          ))}
        </Group>
      )}
      <Hint>
        They stay {main.name}’s and change with it. New chats see them; open ones once the providers
        restart.
      </Hint>
    </section>
  );
}

interface WorkspaceMcpServersProps extends WorkspaceProps {
  readonly others: readonly WorkspaceView[];
}

/** Two servers are the same when all their settings are. */
const keyOf = (server: McpServerSetting): string => JSON.stringify(server);

/** One's own servers, which are on, and those of the others whose names are free here. */
function WorkspaceMcpServers({ workspace, others }: WorkspaceMcpServersProps): ReactElement {
  const { opened } = useWorkspaces();
  const { reloadSettings } = useAppData();
  const { busy, message, clear, run } = useChange();
  const [removing, setRemoving] = useState<McpServerSetting>();
  const own = workspace.mcpServers;
  const isOn = ({ name }: McpServerSetting): boolean => own.some((server) => server.name === name);
  /** Each server of the others, and the name of a workspace that has it. */
  const offered = new Map(
    others.flatMap(({ name, mcpServers }) =>
      mcpServers.map((server) => [keyOf(server), { server, from: name }]),
    ),
  );
  const servers = [
    ...own,
    ...[...offered.values()].map(({ server }) => server).filter((server) => !isOn(server)),
  ].sort((left, right) => left.name.localeCompare(right.name));

  const save = async (server: McpServerSetting, next: readonly McpServerSetting[]) => {
    const done = await run(keyOf(server), () =>
      requestWorkspaceSettings(workspace.id, { mcpServers: next }),
    );
    if (done === undefined) return;
    setRemoving(undefined);
    if (opened?.id === workspace.id) reloadSettings();
  };
  const remove = (server: McpServerSetting): void =>
    void save(
      server,
      own.filter(({ name }) => name !== server.name),
    );
  const change = (server: McpServerSetting, on: boolean): void => {
    if (on) void save(server, [...own, server]);
    else if (offered.has(keyOf(server))) remove(server);
    // Nobody else has it, so its settings would be gone.
    else setRemoving(server);
  };
  return (
    <section className="section">
      <SectionLabel>MCP servers</SectionLabel>
      {removing === undefined ? <ErrorNotice message={message} /> : undefined}
      {workspace.state !== "running" ? (
        <Hint>They can be changed once the workspace has a bot and runs.</Hint>
      ) : servers.length === 0 ? (
        <Hint>No workspace has one yet. Add it in MCP servers, then turn it on here.</Hint>
      ) : (
        <Group>
          {servers.map((server) => {
            const key = keyOf(server);
            const from = offered.get(key)?.from;
            const on = isOn(server);
            return (
              <ToggleRow
                key={key}
                id={`workspace-mcp-${key}`}
                before={<McpServerIcon server={server} />}
                label={server.name}
                detail={on || from === undefined ? undefined : `As in ${from}`}
                checked={on}
                disabled={busy !== undefined}
                busy={busy === key}
                onChange={(next) => change(server, next)}
              />
            );
          })}
        </Group>
      )}
      {servers.length === 0 ? undefined : (
        <Hint>
          A server from another workspace is copied with its keys, and each copy then has settings
          of its own. To use another account, open the workspace and change it in MCP servers.
        </Hint>
      )}
      {removing === undefined ? undefined : (
        <ConfirmDialog
          title={`Remove ${removing.name}?`}
          description="No other workspace has it with these settings, so they are deleted."
          error={message}
          busy={busy !== undefined}
          confirmLabel="Remove"
          onCancel={() => {
            setRemoving(undefined);
            clear();
          }}
          onConfirm={() => remove(removing)}
        />
      )}
    </section>
  );
}

function DeleteWorkspace({ workspace }: WorkspaceProps): ReactElement {
  const { view, opened, open } = useWorkspaces();
  const { busy, message, clear, run } = useChange();
  const [asking, setAsking] = useState(false);
  const remove = async (): Promise<void> => {
    const done = await run("delete", () => requestDeleteWorkspace(workspace.id));
    if (done === undefined) return;
    navigate(workspacesRoute, { replace: true, force: true });
    if (opened?.id === workspace.id && view !== undefined) open(view.own);
  };
  return (
    <section className="section">
      <Group>
        <RowButton
          tone="danger"
          before={<IconTile icon={Trash2} tone="coral" />}
          label="Delete workspace"
          onClick={() => setAsking(true)}
        />
      </Group>
      {asking ? (
        <ConfirmDialog
          title={`Delete ${workspace.name}?`}
          description={`Its files, accounts, chats, schedules and settings are deleted for good. ${workspace.state === "idle" ? "" : "Its bots stay in their messengers, but nothing answers there. Wirebot restarts, and what is running in the other workspaces goes on after that."}`}
          error={message}
          busy={busy !== undefined}
          confirmLabel="Delete"
          onCancel={() => {
            setAsking(false);
            clear();
          }}
          onConfirm={() => void remove()}
        />
      ) : undefined}
    </section>
  );
}
