/**
 * Client routing for the web app and Mini App: one route store, its path
 * (`/app/<tab>/<detail>`; Telegram opens the app at `/miniapp`), and
 * navigation that runs behind the unsaved-changes guard.
 */
import type { MouseEvent } from "react";
import { useSyncExternalStore } from "react";
import { navigateWithUnsavedGuard } from "./telegram.js";

/** The tabs, in the order the bars show them. */
export const tabs = ["settings", "skills", "schedules", "usage"] as const;
export type AppTab = (typeof tabs)[number];
/** Settings pages, in rail order; each is also a deep link (`/app/settings/<page>`). */
export const settingsPages = [
  "new-chats",
  "communication",
  "access",
  "providers",
  "mcp",
  "remote",
] as const;
export type SettingsPage = (typeof settingsPages)[number];

export interface Route {
  readonly tab: AppTab;
  /** A Settings page, a skill name, or a schedule id (`new` for the editor). */
  readonly detail?: string | undefined;
}

export function isSettingsPage(value: string | undefined): value is SettingsPage {
  return (settingsPages as readonly string[]).includes(value ?? "");
}

function isTab(value: string | undefined): value is AppTab {
  return (tabs as readonly string[]).includes(value ?? "");
}

function parseRoute(): Route {
  const [, tab, encoded] = window.location.pathname.split("/").filter((part) => part !== "");
  if (!isTab(tab)) return { tab: "settings" };
  const detail = encoded === undefined ? undefined : decoded(encoded);
  return tab === "settings" && !isSettingsPage(detail) ? { tab } : { tab, detail };
}

function decoded(part: string): string | undefined {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
}

function routeHref({ tab, detail }: Route): string {
  const path = detail === undefined ? tab : `${tab}/${encodeURIComponent(detail)}`;
  // Telegram's launch data stays in the address, so that a reload finds it again.
  return `/app/${path}${window.location.hash}`;
}

function routeEquals(left: Route, right: Route): boolean {
  return left.tab === right.tab && left.detail === right.detail;
}

let current: Route = parseRoute();
const listeners = new Set<() => void>();

function commit(route: Route, replace: boolean): void {
  const href = routeHref(route);
  if (replace) window.history.replaceState(null, "", href);
  else window.history.pushState(null, "", href);
  current = route;
  for (const listener of listeners) listener();
}

interface NavigateOptions {
  readonly replace?: boolean;
  /** Skip the unsaved-changes guard, for example right after a successful save. */
  readonly force?: boolean;
}

/** Moves to a route, asking about unsaved drafts first. */
export function navigate(route: Route, options?: NavigateOptions): void {
  if (routeEquals(route, current)) return;
  const go = (): void => {
    commit(route, options?.replace === true);
    if (options?.replace !== true) window.scrollTo(0, 0);
  };
  if (options?.force === true) go();
  else navigateWithUnsavedGuard(go);
}

// Browser back/forward stays behind the same guard as in-app links.
window.addEventListener("popstate", () => {
  const next = parseRoute();
  if (routeEquals(next, current)) return;
  // Restore the current page while the unsaved-changes guard asks the user.
  window.history.replaceState(null, "", routeHref(current));
  navigateWithUnsavedGuard(() => commit(next, true));
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useRoute(): Route {
  return useSyncExternalStore(subscribe, () => current);
}

/** Anchor props for an in-app link: a real href plus guarded client navigation. */
export function routeLink(route: Route): {
  readonly href: string;
  readonly onClick: (event: MouseEvent<HTMLAnchorElement>) => void;
} {
  return {
    href: routeHref(route),
    onClick: (event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
        return;
      event.preventDefault();
      navigate(route);
    },
  };
}
