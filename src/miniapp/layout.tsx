/**
 * The frame of every page: the phone's tab bar and large title, the desktop's
 * rail and content header, and the breakpoint hook that chooses between them.
 */
import {
  CalendarClock,
  ChevronLeft,
  Gauge,
  LogOut,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import { type ReactElement, type ReactNode, useSyncExternalStore } from "react";
import { cn } from "./cn.js";
import { WirebotLogo } from "./logo.js";
import {
  navigate,
  type Route,
  routeLink,
  type SettingsPage,
  settingsPages,
  useRoute,
} from "./route.js";
import { useTelegramBackButton, webApp } from "./telegram.js";
import { LoadingState, type LoadingStateProps } from "./ui.js";

const desktopQuery = window.matchMedia("(min-width: 900px)");

function subscribeDesktop(listener: () => void): () => void {
  desktopQuery.addEventListener("change", listener);
  return () => desktopQuery.removeEventListener("change", listener);
}

/** Wide browsers get the rail layout; Telegram always uses the phone layout. */
export function useDesktop(): boolean {
  const wide = useSyncExternalStore(subscribeDesktop, () => desktopQuery.matches);
  return wide && webApp === undefined;
}

export const tabItems = [
  { id: "settings", label: "Settings", icon: SlidersHorizontal },
  { id: "skills", label: "Skills", icon: Sparkles },
  { id: "schedules", label: "Schedules", icon: CalendarClock },
  { id: "usage", label: "Usage", icon: Gauge },
] as const;

/** The floating bar of the four tabs, on a tab's own page on phones. */
function TabBar(): ReactElement {
  const route = useRoute();
  return (
    <nav className="tabBar" aria-label="Main navigation">
      {tabItems.map(({ id, label, icon: Icon }) => {
        const selected = route.tab === id;
        return (
          <a
            key={id}
            className={cn("tabBar-item", selected && "tabBar-selected")}
            aria-current={selected ? "page" : undefined}
            {...routeLink({ tab: id })}
          >
            <Icon className="tabBar-icon" aria-hidden="true" />
            <span>{label}</span>
          </a>
        );
      })}
    </nav>
  );
}

interface PageProps {
  readonly title: string;
  /** Below the title; phones only. */
  readonly subtitle?: ReactNode;
  /** The page this one lies under. A tab's own page has none, and the tab bar instead. */
  readonly back?: { readonly label: string; readonly route: Route };
  /** What Telegram's back button does instead of going back at once. */
  readonly onBack?: (() => void) | undefined;
  /** Whether that button is away, while something is under way. */
  readonly busy?: boolean;
  /** What a desktop's header says instead of the page this one lies under, and the title. */
  readonly crumbs?: readonly string[] | undefined;
  /** At the right of a desktop's header, and of the title on a phone. */
  readonly action?: ReactNode;
  /** Between the title and the body; phones only. */
  readonly intro?: ReactNode;
  /** The one action docked at the bottom; phones only. */
  readonly bottomBar?: ReactNode;
  readonly body?: "stack" | "form";
  readonly wide?: boolean;
  readonly children: ReactNode;
}

/** A page: under a header with breadcrumbs on a desktop, under its large title on a phone. */
export function Page(props: PageProps): ReactElement {
  const { title, back, action, bottomBar, body = "stack" } = props;
  const desktop = useDesktop();
  const goBack = props.onBack ?? (back === undefined ? undefined : () => navigate(back.route));
  useTelegramBackButton(props.busy ? undefined : goBack);
  if (desktop) {
    return (
      <>
        <ContentHeader
          crumbs={props.crumbs ?? (back === undefined ? [title] : [back.label, title])}
        >
          {action}
        </ContentHeader>
        <main className="paneBody">
          <div className={cn("pageColumn", props.wide && "pageColumn-wide", body)}>
            {props.children}
          </div>
        </main>
      </>
    );
  }
  return (
    <div className={cn("screen", back !== undefined && "screen-subpage")}>
      {back !== undefined && webApp === undefined ? (
        <a className="backLink" {...routeLink(back.route)}>
          <ChevronLeft aria-hidden="true" />
          {back.label}
        </a>
      ) : undefined}
      <header className="pageTitle">
        <div className="pageTitle-copy">
          <h1>{title}</h1>
          {props.subtitle === undefined ? undefined : (
            <div className="pageTitle-subtitle">{props.subtitle}</div>
          )}
        </div>
        {action === undefined ? undefined : <div className="pageTitle-action">{action}</div>}
      </header>
      {props.intro}
      <main className={cn("screenBody", body, bottomBar !== undefined && "screenBody-withBar")}>
        {props.children}
      </main>
      {bottomBar === undefined ? undefined : <div className="bottomBar">{bottomBar}</div>}
      {back === undefined ? <TabBar /> : undefined}
    </div>
  );
}

/** A tab whose data is still on its way, or did not come. */
export function LoadingTab(props: LoadingStateProps): ReactElement {
  const loading = <LoadingState {...props} />;
  if (useDesktop()) return loading;
  return (
    <div className="screen">
      {loading}
      <TabBar />
    </div>
  );
}

export interface RailSettingsPage {
  readonly page: SettingsPage;
  readonly label: string;
  readonly value: string;
}

interface RailProps {
  readonly route: Route;
  readonly settingsPages: readonly RailSettingsPage[];
  readonly meta: Readonly<Partial<Record<(typeof tabItems)[number]["id"], string | undefined>>>;
  readonly version: string | undefined;
  readonly signOutBusy: boolean;
  readonly onSignOut: () => void;
}

/** The desktop left rail: tabs, Settings pages with their values, and a footer. */
export function Rail(props: RailProps): ReactElement {
  const activePage =
    props.route.tab === "settings" ? (props.route.detail ?? settingsPages[0]) : undefined;
  return (
    <aside className="rail">
      <div className="rail-brand">
        <WirebotLogo className="rail-logo" />
      </div>
      <nav className="rail-nav" aria-label="Main navigation">
        {tabItems.map(({ id, label, icon: Icon }) => {
          const selected = props.route.tab === id;
          const meta = props.meta[id];
          return (
            <div key={id} className="rail-group">
              <a
                className={cn("rail-item", selected && "rail-selected")}
                aria-current={selected ? "page" : undefined}
                {...routeLink({ tab: id })}
              >
                <Icon className="rail-icon" aria-hidden="true" />
                <span className="rail-label">{label}</span>
                {meta === undefined ? undefined : <span className="rail-meta">{meta}</span>}
              </a>
              {id === "settings" && selected ? (
                <div className="rail-pages">
                  {props.settingsPages.map((entry) => (
                    <a
                      key={entry.page}
                      className={cn("rail-page", activePage === entry.page && "rail-pageSelected")}
                      aria-current={activePage === entry.page ? "page" : undefined}
                      {...routeLink({ tab: "settings", detail: entry.page })}
                    >
                      <span className="rail-pageLabel">{entry.label}</span>
                      <span className="rail-pageValue">{entry.value}</span>
                    </a>
                  ))}
                </div>
              ) : undefined}
            </div>
          );
        })}
      </nav>
      <div className="rail-footer">
        <span className="rail-version">
          {props.version === undefined ? "Wirebot" : `Wirebot ${props.version}`}
        </span>
        <button
          type="button"
          className="rail-signOut"
          disabled={props.signOutBusy}
          onClick={props.onSignOut}
        >
          <LogOut aria-hidden="true" />
          Sign out
        </button>
      </div>
    </aside>
  );
}

interface ContentHeaderProps {
  readonly crumbs: readonly ReactNode[];
  readonly children?: ReactNode;
}

/** The desktop content header: breadcrumb on the left, actions on the right. */
export function ContentHeader({ crumbs, children }: ContentHeaderProps): ReactElement {
  return (
    <header className="contentHeader">
      <div className="crumbs">
        {crumbs.map((crumb, index) => (
          <span key={index} className="crumb">
            {index > 0 ? (
              <span className="crumb-separator" aria-hidden="true">
                /
              </span>
            ) : undefined}
            <span className={index === crumbs.length - 1 ? "crumb-current" : undefined}>
              {crumb}
            </span>
          </span>
        ))}
      </div>
      {children === undefined ? undefined : <div className="contentHeader-actions">{children}</div>}
    </header>
  );
}

interface SplitViewProps {
  readonly header: ReactNode;
  readonly list: ReactNode;
  readonly footer?: ReactNode;
  readonly wide?: boolean;
  readonly children: ReactNode;
}

/** Desktop master-detail: a list column beside what is open of it. */
export function SplitView(props: SplitViewProps): ReactElement {
  return (
    <div className={cn("split", props.wide && "split-wide")}>
      <aside className="listCol">
        <div className="listCol-header">{props.header}</div>
        <div className="listCol-body">{props.list}</div>
        {props.footer}
      </aside>
      <div className="pane">{props.children}</div>
    </div>
  );
}
