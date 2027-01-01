/** The signed-in application shell shared by the browser app and the Mini App, and what shows in its place. */
import { Lock } from "lucide-react";
import type { ReactElement } from "react";
import { AppDataProvider, useAppData } from "./data.js";
import { Rail, useDesktop } from "./layout.js";
import { WirebotLogo } from "./logo.js";
import { useRoute } from "./route.js";
import { SchedulesTab } from "./schedules.js";
import { SettingsTab, settingsRailPages } from "./settings.js";
import { SkillsTab } from "./skills.js";
import { webApp } from "./telegram.js";
import { Button, Notice, Placeholder } from "./ui.js";
import { UsageTab } from "./usage.js";

export function SettingsApp({
  provider,
  onSignOut,
}: {
  readonly provider: string;
  readonly onSignOut: () => Promise<void>;
}): ReactElement {
  return (
    <AppDataProvider provider={provider} onSignOut={onSignOut}>
      <Shell />
    </AppDataProvider>
  );
}

function Shell(): ReactElement {
  const route = useRoute();
  const desktop = useDesktop();
  const data = useAppData();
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
  if (!desktop) return content;
  const activeSchedules = data.schedules?.filter((schedule) => schedule.status === "active").length;
  return (
    <div className="desk">
      <Rail
        route={route}
        settingsPages={
          data.settings === undefined ? [] : settingsRailPages(data.settings, data.access)
        }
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
            In a direct message with your bot, send <code>/wirebot web</code> in Slack, or pick{" "}
            <code>/web</code> from the menu of commands in Discord. In Telegram, tap Settings beside
            the message field, then “Open in a browser”.
          </li>
          <li className="signIn-step">Open the private link you get.</li>
        </ol>
        <p className="signIn-note">
          For Wirebot’s owner alone. A link works once and expires in 5 minutes.
        </p>
        {error && (
          <p className="signIn-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </main>
  );
}

/** A Mini App Wirebot does not answer, with its words on why: as one not opened by the owner's button. */
export function Refused({ reason }: { readonly reason: string }): ReactElement {
  return (
    <main className="loadingState loadingState-full">
      <Placeholder
        icon={Lock}
        header="The settings stay closed here"
        description={reason}
        action={
          <Button variant="secondary" onClick={() => webApp?.close()}>
            Back to the chat
          </Button>
        }
      />
    </main>
  );
}
