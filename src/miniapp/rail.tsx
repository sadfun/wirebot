/** The desktop's left rail: the tabs, the pages of Settings with their values, and a footer. */
import { LogOut } from "lucide-react";
import type { ReactElement } from "react";
import { useAppData } from "./data.js";
import { tabLooks } from "./layout.js";
import { WirebotLogo } from "./logo.js";
import { type AppTab, routeLink, settingsPages, tabs, useRoute } from "./route.js";
import { settingsPageValues } from "./settings.js";

export function Rail(): ReactElement {
  const { tab: openTab, detail } = useRoute();
  const { settings, skills, schedules, signOut } = useAppData();
  const activeSchedules = schedules.value?.filter(({ status }) => status === "active");
  const meta: Readonly<Partial<Record<AppTab, string | undefined>>> = {
    skills: skills.value && String(skills.value.length),
    schedules: activeSchedules && `${activeSchedules.length} active`,
  };
  const version = settings.value?.wirebotVersion;
  return (
    <aside className="stack rail">
      <div className="rail-brand">
        <WirebotLogo />
      </div>
      <nav className="stack rail-nav" aria-label="Main navigation">
        {tabs.map((tab) => {
          const [label, Icon] = tabLooks[tab];
          return (
            <div key={tab}>
              <a
                className="rail-item"
                aria-current={tab === openTab ? "page" : undefined}
                {...routeLink({ tab })}
              >
                <Icon aria-hidden="true" />
                <span className="rail-label">{label}</span>
                {meta[tab] === undefined ? undefined : (
                  <span className="rail-meta">{meta[tab]}</span>
                )}
              </a>
              {tab === "settings" && tab === openTab ? (
                <div className="stack rail-pages">
                  {settings.value === undefined
                    ? undefined
                    : settingsPageValues(settings.value).map(({ page, label, value }) => (
                        <a
                          key={page}
                          className="spread rail-page"
                          aria-current={page === (detail ?? settingsPages[0]) ? "page" : undefined}
                          {...routeLink({ tab, detail: page })}
                        >
                          <span className="rail-pageLabel">{label}</span>
                          <span className="oneLine rail-pageValue">{value}</span>
                        </a>
                      ))}
                </div>
              ) : undefined}
            </div>
          );
        })}
      </nav>
      <div className="spread rail-footer">
        <span className="rail-version">
          {version === undefined ? "Wirebot" : `Wirebot ${version}`}
        </span>
        <button
          type="button"
          className="rail-signOut"
          disabled={signOut.busy}
          onClick={() => void signOut.run()}
        >
          <LogOut aria-hidden="true" />
          Sign out
        </button>
      </div>
    </aside>
  );
}
