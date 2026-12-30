/**
 * The Settings tab: a summary home on phones, and a page per topic (new chat
 * defaults, providers, MCP servers, remote session, workspaces) that the
 * desktop rail lists with their current values. Everything shown is the
 * server's settings view; every change saves at once and answers with the
 * whole view again.
 */
import {
  Cpu,
  Layers,
  LogOut,
  type LucideIcon,
  MessageSquarePlus,
  MonitorSmartphone,
  Plug,
} from "lucide-react";
import { type ReactElement, type ReactNode, useState } from "react";
import { requestSettingsUpdate } from "./api.js";
import type { SettingsView } from "./controller.js";
import { useAppData, useWorkspaces } from "./data.js";
import {
  ContentHeader,
  PageTitle,
  type RailSettingsPage,
  Screen,
  ScreenBody,
  SubpageHeader,
  TabBar,
  useDesktop,
  useSubpageBack,
} from "./layout.js";
import { WirebotLogo } from "./logo.js";
import { McpServers } from "./mcp-servers.js";
import { NewChatDefaults } from "./new-chats.js";
import { ProvidersPage } from "./providers.js";
import {
  isSettingsPage,
  type Route,
  routeLink,
  type SettingsPage,
  settingsPages,
  useRoute,
} from "./route.js";
import type { WorkspacesView } from "./server.js";
import { messageOf } from "./shared.js";
import { notifyHaptic, telegramReady } from "./telegram.js";
import {
  Group,
  Hint,
  IconTile,
  LoadingState,
  Notice,
  RowLink,
  ToggleRow,
  type Tone,
} from "./ui.js";
import { Workspaces, workspacesRoute } from "./workspaces.js";

const pageTitles: Readonly<Record<SettingsPage, string>> = {
  "new-chats": "New chats",
  providers: "Providers",
  mcp: "MCP servers",
  remote: "Remote session",
  workspaces: "Workspaces",
};

const pageIcons: Readonly<Record<SettingsPage, readonly [LucideIcon, Tone]>> = {
  "new-chats": [MessageSquarePlus, "blue"],
  providers: [Cpu, "violet"],
  mcp: [Plug, "amber"],
  remote: [MonitorSmartphone, "teal"],
  workspaces: [Layers, "coral"],
};

function PageIcon({ page }: { readonly page: SettingsPage }): ReactElement {
  const [icon, tone] = pageIcons[page];
  return <IconTile icon={icon} tone={tone} />;
}

const settingsRoute: Route = { tab: "settings" };

export function SettingsTab(): ReactElement {
  const route = useRoute();
  const desktop = useDesktop();
  const data = useAppData();
  const { view } = useWorkspaces();
  const { detail, item } = route;
  const canOpen = detail !== "workspaces" || view?.manages !== false;
  const page = isSettingsPage(detail) && canOpen ? detail : undefined;
  // The workspaces have a page even while the opened one does not run.
  if (page === "workspaces") {
    const name = view?.workspaces.find(({ id }) => id === item)?.name ?? "Workspace";
    return (
      <SettingsPageView
        titles={item === undefined ? [pageTitles.workspaces] : [pageTitles.workspaces, name]}
        back={item === undefined ? settingsRoute : workspacesRoute}
        desktop={desktop}
      >
        <Workspaces key={item} id={item} />
      </SettingsPageView>
    );
  }
  if (data.settings === undefined) {
    const loading = (
      <LoadingState
        header={data.settingsError === undefined ? "Loading settings" : "Couldn’t open settings"}
        description="Asking the providers for their options…"
        error={data.settingsError}
        onRetry={data.reloadSettings}
      />
    );
    if (desktop) return loading;
    return (
      <Screen>
        {loading}
        <TabBar route={route} />
      </Screen>
    );
  }
  if (page === undefined && !desktop) {
    return <SettingsHome settings={data.settings} route={route} />;
  }
  const shown = page ?? settingsPages[0];
  return (
    <SettingsPageView titles={[pageTitles[shown]]} back={settingsRoute} desktop={desktop}>
      <PageBody page={shown} settings={data.settings} />
    </SettingsPageView>
  );
}

/** Labels and current values of the pages there are, for the desktop rail and the phone home list. */
export function settingsRailPages(
  settings: SettingsView | undefined,
  workspaces: WorkspacesView | undefined,
): readonly RailSettingsPage[] {
  const values: Partial<Record<SettingsPage, string>> = {};
  if (settings !== undefined) {
    values["new-chats"] =
      settings.fields.find((field) => field.agent === undefined)?.value ?? "None";
    values.providers = providersSummary(settings);
    values.mcp = countLabel(settings.mcpServers.length, "server");
    values.remote = settings.remoteClientContext ? "On" : "Off";
  }
  if (workspaces?.manages === true) values.workspaces = workspacesSummary(workspaces);
  return settingsPages.flatMap((page) => {
    const value = values[page];
    return value === undefined ? [] : [{ page, label: pageTitles[page], value }];
  });
}

function workspacesSummary({ workspaces }: WorkspacesView): string {
  const failed = workspaces.filter(({ state }) => state === "failed").length;
  return failed === 0 ? String(workspaces.length) : `${failed} not running`;
}

function providersSummary(settings: SettingsView): string {
  const waiting = notSignedIn(settings);
  if (settings.agents.length === 0) return "None";
  return waiting === 0 ? "Signed in" : `${waiting} not signed in`;
}

function notSignedIn(settings: SettingsView): number {
  return settings.agents.filter((agent) => !agent.signedIn).length;
}

function countLabel(count: number, noun: string): string {
  if (count === 0) return "None";
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function SettingsHome({
  settings,
  route,
}: {
  readonly settings: SettingsView;
  readonly route: Route;
}): ReactElement {
  const data = useAppData();
  const { view } = useWorkspaces();
  // The remote toggle sits on the home itself; a page for one switch is a needless tap.
  const rows = settingsRailPages(settings, view).filter((entry) => entry.page !== "remote");
  return (
    <Screen>
      <PageTitle title="Settings" />
      <ScreenBody className="stack">
        <section className="section">
          <Group>
            {rows.map((entry) => (
              <RowLink
                key={entry.page}
                before={<PageIcon page={entry.page} />}
                label={entry.label}
                value={
                  entry.page === "providers" && notSignedIn(settings) > 0 ? (
                    <span className="text-warning">{entry.value}</span>
                  ) : (
                    entry.value
                  )
                }
                chevron
                {...routeLink({ tab: "settings", detail: entry.page })}
              />
            ))}
          </Group>
          <Hint>Changes save at once and apply to sessions started after them.</Hint>
        </section>
        <section className="section">
          <Group>
            <RemoteContextToggle icon />
          </Group>
        </section>
        <footer className="appFooter">
          <WirebotLogo className="appFooter-logo" />
          <span>{settings.wirebotVersion}</span>
          {telegramReady ? undefined : (
            <button
              type="button"
              className="linkButton"
              disabled={data.signOutBusy}
              onClick={data.signOut}
            >
              <LogOut aria-hidden="true" />
              Sign out
            </button>
          )}
        </footer>
        {data.signOutError === undefined ? undefined : (
          <Notice tone="error">{data.signOutError}</Notice>
        )}
      </ScreenBody>
      <TabBar route={route} />
    </Screen>
  );
}

interface SettingsPageViewProps {
  /** The page's own title, after that of the page it is reached from, if not Settings itself. */
  readonly titles: readonly string[];
  readonly back: Route;
  readonly desktop: boolean;
  readonly children: ReactNode;
}

/** The desktop content header and pane, or the phone sub-page. */
function SettingsPageView({
  titles,
  back,
  desktop,
  children,
}: SettingsPageViewProps): ReactElement {
  useSubpageBack(back);
  const crumbs = ["Settings", ...titles];
  if (desktop) {
    return (
      <>
        <ContentHeader crumbs={crumbs} />
        <main className="paneBody">
          <div className="pageColumn stack">{children}</div>
        </main>
      </>
    );
  }
  const [title = "", from = ""] = crumbs.toReversed();
  return (
    <Screen className="screen-subpage">
      <SubpageHeader back={{ label: from, route: back }} title={title} />
      <ScreenBody className="stack">{children}</ScreenBody>
    </Screen>
  );
}

function PageBody({
  page,
  settings,
}: {
  readonly page: Exclude<SettingsPage, "workspaces">;
  readonly settings: SettingsView;
}): ReactElement {
  switch (page) {
    case "new-chats":
      return <NewChatDefaults settings={settings} />;
    case "providers":
      return <ProvidersPage agents={settings.agents} />;
    case "mcp":
      return <McpServers servers={settings.mcpServers} />;
    case "remote":
      return <RemotePage />;
  }
}

function RemotePage(): ReactElement {
  return (
    <section className="section">
      <Group>
        <RemoteContextToggle icon />
      </Group>
      <Hint>
        On by default. Each new session is told that you work through a chat app, not at the machine
        it runs on, and how files reach you there.
      </Hint>
    </section>
  );
}

/** Saves the moment it is switched; there is no draft to keep. */
function RemoteContextToggle({ icon }: { readonly icon?: boolean }): ReactElement {
  const data = useAppData();
  const [pending, setPending] = useState<boolean>();
  const [error, setError] = useState<string>();
  const current = data.settings?.remoteClientContext ?? true;
  const change = async (next: boolean): Promise<void> => {
    if (pending !== undefined) return;
    setPending(next);
    setError(undefined);
    try {
      data.setSettings(await requestSettingsUpdate({ remoteClientContext: next }));
      notifyHaptic("success");
    } catch (changeError) {
      setError(messageOf(changeError));
      notifyHaptic("error");
    } finally {
      setPending(undefined);
    }
  };
  return (
    <ToggleRow
      id="wirebot-remote-client-context"
      before={icon ? <PageIcon page="remote" /> : undefined}
      label="Remote session context"
      detail={error ?? "Wirebot avoids host-local UI and localhost handoffs."}
      error={error !== undefined}
      checked={pending ?? current}
      busy={pending !== undefined}
      onChange={(next) => void change(next)}
    />
  );
}
