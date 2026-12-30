/** The signed-in application shell shared by the browser app and the Mini App. */
import { RefreshCw } from "lucide-react";
import type { ReactElement } from "react";
import { AppDataProvider, useAppData, useWorkspaces, WorkspacesProvider } from "./data.js";
import { Rail, useDesktop } from "./layout.js";
import { WirebotLogo } from "./logo.js";
import { ChoiceRow } from "./picker.js";
import { navigate, useRoute } from "./route.js";
import { SchedulesTab } from "./schedules.js";
import { SettingsTab, settingsRailPages } from "./settings.js";
import { SkillsTab } from "./skills.js";
import { navigateWithUnsavedGuard } from "./telegram.js";
import { Group, Notice, Placeholder } from "./ui.js";
import { UsageTab } from "./usage.js";

interface SettingsAppProps {
  readonly provider: string;
  readonly onSignOut: () => Promise<void>;
}

export function SettingsApp(props: SettingsAppProps): ReactElement {
  return (
    <WorkspacesProvider>
      <OpenedWorkspace {...props} />
    </WorkspacesProvider>
  );
}

/** Everything the app shows is of one workspace, so another one's starts afresh. */
function OpenedWorkspace(props: SettingsAppProps): ReactElement {
  const { openedKey } = useWorkspaces();
  return (
    <AppDataProvider key={openedKey} {...props}>
      <Shell />
    </AppDataProvider>
  );
}

/** What is left of the page once Wirebot restarts: its next start may have another address, and knows of no sign-in. */
export function Restarting(): ReactElement {
  return (
    <Placeholder
      icon={RefreshCw}
      header="Wirebot restarts"
      description="It takes up to a minute, and then goes on with what it was doing. Open this page again from the bot then."
    />
  );
}

/** Chooses the workspace the app shows; there is nothing to choose for a person of only one. */
function WorkspaceSwitcher(): ReactElement | undefined {
  const { view, opened, open } = useWorkspaces();
  const route = useRoute();
  if (view === undefined || view.workspaces.length < 2) return undefined;
  const change = (id: string): void =>
    navigateWithUnsavedGuard(() => {
      open(id);
      // An open skill or schedule is of the workspace before.
      if (route.tab !== "settings") navigate({ tab: route.tab }, { force: true });
    });
  return (
    <Group className="workspaceSwitcher">
      <ChoiceRow
        label="Workspace"
        description="Each has its own bots, files, accounts and settings."
        options={view.workspaces.map(({ id, name }) => ({ value: id, label: name }))}
        value={opened?.id}
        onChange={change}
      />
    </Group>
  );
}

function Shell(): ReactElement {
  const route = useRoute();
  const desktop = useDesktop();
  const data = useAppData();
  const { view } = useWorkspaces();
  const content =
    route.tab === "settings" ? (
      <SettingsTab />
    ) : route.tab === "skills" ? (
      <SkillsTab />
    ) : route.tab === "schedules" ? (
      <SchedulesTab />
    ) : (
      <UsageTab />
    );
  if (!desktop) {
    return (
      <>
        {route.detail === undefined ? <WorkspaceSwitcher /> : undefined}
        {content}
      </>
    );
  }
  const activeSchedules = data.schedules?.filter((schedule) => schedule.status === "active").length;
  return (
    <div className="desk">
      <Rail
        route={route}
        switcher={<WorkspaceSwitcher />}
        settingsPages={settingsRailPages(data.settings, view)}
        meta={{
          skills: data.skills === undefined ? undefined : String(data.skills.length),
          schedules: activeSchedules === undefined ? undefined : `${activeSchedules} active`,
        }}
        version={data.settings?.wirebotVersion}
        signOutBusy={data.signOutBusy}
        onSignOut={data.signOut}
      />
      <div className="deskContent">
        {data.signOutError === undefined ? undefined : (
          <div className="deskNotice">
            <Notice tone="error">{data.signOutError}</Notice>
          </div>
        )}
        {content}
      </div>
    </div>
  );
}

export function SignIn({ error }: { readonly error: string | undefined }): ReactElement {
  return (
    <main className="signIn">
      <div className="signIn-card">
        <WirebotLogo className="signIn-logo" />
        <h1>Sign in to Wirebot</h1>
        <p className="signIn-lead">Manage your providers, skills, schedules and usage.</p>
        <ol className="signIn-steps">
          <li className="signIn-step">
            Send <code>/web</code> to your bot in Telegram or in a direct message in Discord, or{" "}
            <code>/wirebot web</code> in a direct message in Slack.
          </li>
          <li className="signIn-step">Open the private link it replies with.</li>
        </ol>
        <p className="signIn-note">Admins only. A link works once and expires in 5 minutes.</p>
        {error && (
          <p className="signIn-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </main>
  );
}
