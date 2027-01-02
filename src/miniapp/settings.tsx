/**
 * The Settings tab: a summary home on phones, and a page per topic (new chat
 * defaults, communication mode, access, providers, MCP servers, remote
 * session) that the desktop rail lists with their current values. Everything shown is the server's settings view;
 * every change saves at once and answers with the whole view again.
 */
import {
  Cpu,
  LogOut,
  type LucideIcon,
  MessageSquarePlus,
  MessagesSquare,
  MonitorSmartphone,
  Plug,
  UsersRound,
} from "lucide-react";
import type { ReactElement } from "react";
import { AccessPage } from "./access-page.js";
import { call } from "./api.js";
import { CommunicationPage } from "./communication.js";
import type { SettingsView } from "./controller.js";
import { useAppData } from "./data.js";
import { LoadingTab, Page, useDesktop } from "./layout.js";
import { WirebotLogo } from "./logo.js";
import { McpServers } from "./mcp-servers.js";
import { NewChatDefaults } from "./new-chats.js";
import { ProvidersPage } from "./providers.js";
import { isSettingsPage, routeLink, type SettingsPage, settingsPages, useRoute } from "./route.js";
import { messageOf, useAction } from "./shared.js";
import { webApp } from "./telegram.js";
import { Failure, Group, Hint, IconTile, RowLink, Section, ToggleRow, type Tone } from "./ui.js";

const pageTitles: Readonly<Record<SettingsPage, string>> = {
  "new-chats": "New chats",
  communication: "Communication mode",
  access: "Access",
  providers: "Providers",
  mcp: "MCP servers",
  remote: "Remote session",
};

const pageIcons: Readonly<Record<SettingsPage, readonly [LucideIcon, Tone]>> = {
  "new-chats": [MessageSquarePlus, "blue"],
  communication: [MessagesSquare, "coral"],
  access: [UsersRound, "green"],
  providers: [Cpu, "violet"],
  mcp: [Plug, "amber"],
  remote: [MonitorSmartphone, "teal"],
};

function PageIcon({ page }: { readonly page: SettingsPage }): ReactElement {
  const [icon, tone] = pageIcons[page];
  return <IconTile icon={icon} tone={tone} />;
}

export function SettingsTab(): ReactElement {
  const route = useRoute();
  const desktop = useDesktop();
  const { value: settings, error, load } = useAppData().settings;
  if (settings === undefined) {
    return (
      <LoadingTab
        loading="Loading settings"
        description="Asking the providers for their options…"
        error={error}
        failed="Couldn’t open settings"
        onRetry={() => void load()}
      />
    );
  }
  const page = isSettingsPage(route.detail) ? route.detail : desktop ? settingsPages[0] : undefined;
  if (page === undefined) return <SettingsHome settings={settings} />;
  return (
    <Page title={pageTitles[page]} back={{ label: "Settings", route: { tab: "settings" } }}>
      <PageBody page={page} settings={settings} />
    </Page>
  );
}

interface SettingsPageValue {
  readonly page: SettingsPage;
  readonly label: string;
  readonly value: string;
}

/** The pages with their current values, for the desktop's rail and the phone's home. */
export function settingsPageValues(settings: SettingsView): readonly SettingsPageValue[] {
  const values: Readonly<Record<SettingsPage, string>> = {
    "new-chats": settings.fields.find((field) => field.agent === undefined)?.value ?? "None",
    communication: settings.communicationMode === "bot" ? "Bot" : "Thread",
    access: "",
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

function SettingsHome({ settings }: { readonly settings: SettingsView }): ReactElement {
  const { signOut } = useAppData();
  // The remote toggle sits on the home itself; a page for one switch is a needless tap.
  const rows = settingsPageValues(settings).filter((entry) => entry.page !== "remote");
  return (
    <Page title="Settings">
      <Section>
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
      </Section>
      <Section>
        <Group>
          <RemoteContextToggle />
        </Group>
      </Section>
      <footer className="stack appFooter">
        <WirebotLogo />
        <span>{settings.wirebotVersion}</span>
        {webApp === undefined ? (
          <button
            type="button"
            className="linkButton"
            disabled={signOut.busy}
            onClick={() => void signOut.run()}
          >
            <LogOut aria-hidden="true" />
            Sign out
          </button>
        ) : undefined}
      </footer>
      <Failure error={signOut.error} />
    </Page>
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
    case "communication":
      return <CommunicationPage />;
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

function RemotePage(): ReactElement {
  return (
    <Section>
      <Group>
        <RemoteContextToggle />
      </Group>
      <Hint>
        On by default. Each new session is told that you work through a chat app, not at the machine
        it runs on, and how files reach you there.
      </Hint>
    </Section>
  );
}

/** Saves the moment it is switched; there is no draft to keep. */
function RemoteContextToggle(): ReactElement {
  const { settings } = useAppData();
  const { busy, doing, error, run } = useAction(async (next: boolean) => {
    const view = await call("updateSettings", { remoteClientContext: next });
    settings.update(() => view);
  });
  return (
    <ToggleRow
      id="wirebot-remote-client-context"
      before={<PageIcon page="remote" />}
      label="Remote session context"
      detail={
        error === undefined
          ? "Wirebot avoids host-local UI and localhost handoffs."
          : messageOf(error)
      }
      error={error !== undefined}
      checked={doing ?? settings.value?.remoteClientContext ?? true}
      busy={busy}
      onChange={(next) => void run(next)}
    />
  );
}
