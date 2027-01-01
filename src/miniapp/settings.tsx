/**
 * The Settings tab: a summary home on phones, and a page per topic (new chat
 * defaults, access, providers, MCP servers, remote session) that the desktop
 * rail lists with their current values. Everything shown is the server's
 * settings view, and whom the owner lets in; every change saves at once and
 * answers with the whole view again.
 */
import {
  Cpu,
  LogOut,
  type LucideIcon,
  MessageSquarePlus,
  MonitorSmartphone,
  Plug,
  UsersRound,
} from "lucide-react";
import { type ReactElement, type ReactNode, useState } from "react";
import type { AccessView } from "./access.js";
import { AccessPage } from "./access-page.js";
import { countOf } from "./access-words.js";
import { requestSettingsUpdate } from "./api.js";
import { OpenInBrowser } from "./browser-link.js";
import type { SettingsView } from "./controller.js";
import { useAppData } from "./data.js";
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

const pageTitles: Readonly<Record<SettingsPage, string>> = {
  "new-chats": "New chats",
  access: "Access",
  providers: "Providers",
  mcp: "MCP servers",
  remote: "Remote session",
};

const pageIcons: Readonly<Record<SettingsPage, readonly [LucideIcon, Tone]>> = {
  "new-chats": [MessageSquarePlus, "blue"],
  access: [UsersRound, "green"],
  providers: [Cpu, "violet"],
  mcp: [Plug, "amber"],
  remote: [MonitorSmartphone, "teal"],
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
  const page = isSettingsPage(route.detail) ? route.detail : undefined;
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
  if (desktop) return <SettingsPageView page={page ?? settingsPages[0]} desktop />;
  if (page === undefined) {
    return <SettingsHome settings={data.settings} access={data.access} route={route} />;
  }
  return <SettingsPageView page={page} desktop={false} />;
}

/** Labels and current values for the desktop rail and the phone home list. */
export function settingsRailPages(
  settings: SettingsView,
  access: AccessView | undefined,
): readonly RailSettingsPage[] {
  const values: Readonly<Record<SettingsPage, string>> = {
    "new-chats": settings.fields.find((field) => field.agent === undefined)?.value ?? "None",
    access: access === undefined ? "" : countOf(access.messengers),
    providers: providersSummary(settings),
    mcp: countLabel(settings.mcpServers.length, "server"),
    remote: settings.remoteClientContext ? "On" : "Off",
  };
  return settingsPages.map((page) => ({ page, label: pageTitles[page], value: values[page] }));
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
  access,
  route,
}: {
  readonly settings: SettingsView;
  readonly access: AccessView | undefined;
  readonly route: Route;
}): ReactElement {
  const data = useAppData();
  // The remote toggle sits on the home itself; a page for one switch is a needless tap.
  const rows = settingsRailPages(settings, access).filter((entry) => entry.page !== "remote");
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
          <Hint>
            Changes save at once. Those to new chats apply to sessions started after them.
          </Hint>
        </section>
        <section className="section">
          <Group>
            <RemoteContextToggle icon />
            {telegramReady ? <OpenInBrowser /> : undefined}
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

function SettingsPageView({
  page,
  desktop,
}: {
  readonly page: SettingsPage;
  readonly desktop: boolean;
}): ReactElement {
  useSubpageBack(settingsRoute);
  const settings = useAppData().settings;
  if (settings === undefined) throw new Error("Settings pages need the loaded settings");
  const frame = (
    <PageFrame page={page} desktop={desktop}>
      <PageBody page={page} settings={settings} />
    </PageFrame>
  );
  if (desktop) return frame;
  return (
    <Screen className="screen-subpage">
      <SubpageHeader back={{ label: "Settings", route: settingsRoute }} title={pageTitles[page]} />
      {frame}
    </Screen>
  );
}

function PageBody({
  page,
  settings,
}: {
  readonly page: SettingsPage;
  readonly settings: SettingsView;
}): ReactElement {
  switch (page) {
    case "new-chats":
      return <NewChatDefaults settings={settings} />;
    case "access":
      return <AccessPage />;
    case "providers":
      return <ProvidersPage agents={settings.agents} />;
    case "mcp":
      return <McpServers servers={settings.mcpServers} />;
    case "remote":
      return <RemotePage />;
  }
}

/** The desktop content header and pane, or the phone sub-page body. */
function PageFrame({
  page,
  desktop,
  children,
}: {
  readonly page: SettingsPage;
  readonly desktop: boolean;
  readonly children: ReactNode;
}): ReactElement {
  if (desktop) {
    return (
      <>
        <ContentHeader crumbs={["Settings", pageTitles[page]]} />
        <main className="paneBody">
          <div className="pageColumn stack">{children}</div>
        </main>
      </>
    );
  }
  return <ScreenBody className="stack">{children}</ScreenBody>;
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
