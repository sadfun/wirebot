/** The signed-in application shell shared by the browser app and the Mini App. */
import type { ReactElement } from "react";
import { AppDataProvider, useAppData } from "./data.js";
import { Rail, useDesktop } from "./layout.js";
import { WirebotLogo } from "./logo.js";
import { useRoute } from "./route.js";
import { SchedulesTab } from "./schedules.js";
import { SettingsTab, settingsRailPages } from "./settings.js";
import { SkillsTab } from "./skills.js";
import { Failure } from "./ui.js";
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
  const settings = data.settings.value;
  const skills = data.skills.value;
  const activeSchedules = data.schedules.value?.filter(
    (schedule) => schedule.status === "active",
  ).length;
  return (
    <div className="desk">
      <Rail
        route={route}
        settingsPages={settings === undefined ? [] : settingsRailPages(settings)}
        meta={{
          skills: skills === undefined ? undefined : String(skills.length),
          schedules: activeSchedules === undefined ? undefined : `${activeSchedules} active`,
        }}
        version={settings?.wirebotVersion}
        signOutBusy={data.signOut.busy}
        onSignOut={() => void data.signOut.run()}
      />
      <div className="stack deskContent">
        {data.signOut.error === undefined ? undefined : (
          <div className="deskNotice">
            <Failure error={data.signOut.error} />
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
      <div className="card signIn-card">
        <WirebotLogo />
        <h1>Sign in to Wirebot</h1>
        <p className="signIn-lead">Manage your providers, skills, schedules and usage.</p>
        <ol className="stack signIn-steps">
          <li className="signIn-step tone-accent">
            Send <code>/web</code> to your bot in Telegram or in a direct message in Discord, or{" "}
            <code>/wirebot web</code> in a direct message in Slack.
          </li>
          <li className="signIn-step tone-accent">Open the private link it replies with.</li>
        </ol>
        <p className="signIn-note">
          For Wirebot’s owner only. A link works once and expires in 5 minutes.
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
